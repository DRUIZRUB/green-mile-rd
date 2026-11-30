'use strict';

const crypto = require('node:crypto');
const admin = require('firebase-admin');
const { getConfig } = require('../config');

/**
 * Servicio de Notificaciones Push (Teléfono + Segundo Plano / Pantalla Bloqueada)
 * Green Mile Construction RD
 *
 * Soporta:
 * - Android nativo (Capacitor @capacitor/push-notifications -> FCM)
 * - iOS nativo (Capacitor @capacitor/push-notifications -> APNs/FCM)
 * - Web / PWA móvil y escritorio (Firebase Cloud Messaging Web Push vía Service Worker)
 *
 * Los tokens de dispositivo se almacenan en Firestore: `push_tokens/{sha256_prefix}`
 */

const PUSH_COLLECTION = 'push_tokens';
const ANDROID_CHANNEL_ID = 'green_mile_alerts';
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential'
]);

function hashTokenId(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex').slice(0, 32);
}

function cleanDigits(val) {
  return String(val || '').replace(/\D/g, '');
}

function fmtRD(n) {
  return 'RD$ ' + Math.round(Number(n) || 0).toLocaleString('en-US');
}

function resolveAbsoluteUrl(relativeOrAbs) {
  const cfg = getConfig();
  const base = String(cfg.appBaseUrl || 'https://green-mile-rd.web.app').replace(/\/$/, '');
  const target = String(relativeOrAbs || '/').trim();
  if (/^https?:\/\//i.test(target)) return target;
  return `${base}/${target.replace(/^\.?\//, '')}`;
}

/**
 * Construye el payload multicast FCM de alta prioridad para despertar pantalla /
 * entregarse en pantalla bloqueada y app cerrada en Android, iOS y Web/PWA.
 */
function buildMulticastPayload(tokens, opts = {}) {
  const title = String(opts.title || 'Green Mile RD').slice(0, 120);
  const body = String(opts.body || 'Tienes una nueva actualización en Green Mile Construction RD.').slice(0, 300);
  const relUrl = String(opts.url || '/index.html?tab=profile');
  const absUrl = resolveAbsoluteUrl(relUrl);
  const tag = String(opts.tag || opts.type || 'green-mile-alert').slice(0, 64);

  const rawData = Object.assign(
    {
      title,
      body,
      url: relUrl,
      absoluteUrl: absUrl,
      type: String(opts.type || 'general'),
      tag
    },
    opts.data || {}
  );

  // FCM data values must all be strings
  const data = {};
  for (const [k, v] of Object.entries(rawData)) {
    if (v !== undefined && v !== null) {
      data[String(k)] = String(v);
    }
  }

  return {
    tokens,
    notification: {
      title,
      body
    },
    data,
    android: {
      priority: 'high',
      ttl: 86400 * 1000,
      notification: {
        channelId: ANDROID_CHANNEL_ID,
        title,
        body,
        sound: 'default',
        defaultSound: true,
        defaultVibrateTimings: true,
        visibility: 'public',
        color: '#B85A27',
        tag,
        clickAction: 'FCM_PLUGIN_ACTIVITY'
      }
    },
    apns: {
      headers: {
        'apns-priority': '10',
        'apns-push-type': 'alert'
      },
      payload: {
        aps: {
          alert: { title, body },
          sound: 'default',
          badge: 1,
          'mutable-content': 1,
          'content-available': 1
        }
      }
    },
    webpush: {
      headers: {
        Urgency: 'high',
        TTL: '86400'
      },
      notification: {
        title,
        body,
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        vibrate: [200, 100, 200],
        requireInteraction: true,
        tag,
        renotify: true,
        data: { url: relUrl, absoluteUrl: absUrl }
      },
      fcmOptions: {
        link: absUrl
      }
    }
  };
}

/**
 * Registra o actualiza un token FCM de dispositivo en Firestore.
 */
async function registerPushToken(db, payload = {}) {
  const token = String(payload.token || '').trim();
  if (!token || token.length < 20) {
    return { ok: false, error: 'Token FCM inválido o demasiado corto.' };
  }

  const platformRaw = String(payload.platform || 'web').toLowerCase();
  const platform = ['web', 'android', 'ios'].includes(platformRaw) ? platformRaw : 'web';

  const roleRaw = String(payload.role || 'guest').toLowerCase();
  const role = ['admin', 'owner', 'contractor', 'both', 'guest'].includes(roleRaw) ? roleRaw : 'guest';

  const bookingIds = Array.isArray(payload.bookingIds)
    ? Array.from(new Set(payload.bookingIds.map((b) => String(b).trim()).filter(Boolean))).slice(0, 60)
    : [];

  const docId = hashTokenId(token);
  const ref = db.collection(PUSH_COLLECTION).doc(docId);

  const docData = {
    token,
    platform,
    role,
    isAdmin: Boolean(payload.isAdmin || role === 'admin'),
    ownerId: String(payload.ownerId || '').trim(),
    rncDigits: cleanDigits(payload.rncDigits || payload.rnc),
    phoneDigits: cleanDigits(payload.phoneDigits || payload.phone),
    deviceLabel: String(payload.deviceLabel || '').slice(0, 120),
    active: true,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };

  if (bookingIds.length) {
    docData.bookingIds = admin.firestore.FieldValue.arrayUnion(...bookingIds);
  }

  await ref.set(docData, { merge: true });
  return { ok: true, id: docId, platform, role: docData.isAdmin ? 'admin' : role };
}

/**
 * Desactiva un token FCM cuando el usuario deshabilita notificaciones.
 */
async function unregisterPushToken(db, token) {
  const clean = String(token || '').trim();
  if (!clean) return { ok: false, error: 'Token requerido.' };
  const docId = hashTokenId(clean);
  await db.collection(PUSH_COLLECTION).doc(docId).set(
    {
      active: false,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  return { ok: true, id: docId };
}

/**
 * Envía una notificación push a una lista explícita de tokens FCM y limpia los tokens expirados.
 */
async function sendPushToTokens(db, tokens, notification, messagingClient = null) {
  const uniqueTokens = Array.from(new Set((tokens || []).map((t) => String(t || '').trim()).filter((t) => t.length >= 20)));
  if (!uniqueTokens.length) {
    return { sent: 0, failed: 0, cleaned: 0, skipped: true, reason: 'NO_TOKENS' };
  }

  const messaging = messagingClient || admin.messaging();
  let totalSuccess = 0;
  let totalFailure = 0;
  const deadTokens = [];

  // FCM sendEachForMulticast soporta hasta 500 tokens por lote
  for (let i = 0; i < uniqueTokens.length; i += 500) {
    const batch = uniqueTokens.slice(i, i + 500);
    const payload = buildMulticastPayload(batch, notification);
    const res = await messaging.sendEachForMulticast(payload);
    totalSuccess += res.successCount || 0;
    totalFailure += res.failureCount || 0;

    if (Array.isArray(res.responses)) {
      res.responses.forEach((r, idx) => {
        if (!r.success && r.error && DEAD_TOKEN_CODES.has(r.error.code)) {
          deadTokens.push(batch[idx]);
        }
      });
    }
  }

  // Marcar tokens inválidos/expirados como inactivos para mantener limpia la colección
  if (db && deadTokens.length) {
    await Promise.all(
      deadTokens.map((tok) =>
        db.collection(PUSH_COLLECTION).doc(hashTokenId(tok)).set(
          { active: false, lastError: 'UNREGISTERED', updatedAt: admin.firestore.FieldValue.serverTimestamp() },
          { merge: true }
        ).catch(() => {})
      )
    );
  }

  return {
    sent: totalSuccess,
    failed: totalFailure,
    cleaned: deadTokens.length,
    totalTargets: uniqueTokens.length
  };
}

/**
 * Consulta los tokens activos que coinciden con una audiencia o destinatario específico.
 */
async function resolveTargetTokens(db, target = {}) {
  if (target.token) {
    return [String(target.token).trim()].filter(Boolean);
  }
  if (!db) return [];

  const tokens = new Set();
  const col = db.collection(PUSH_COLLECTION);
  const queries = [];

  const audience = String(target.audience || '').toLowerCase();
  if (audience === 'all') {
    queries.push(col.where('active', '==', true).get());
  } else if (audience === 'admins') {
    queries.push(col.where('active', '==', true).where('isAdmin', '==', true).get());
  } else if (audience === 'owners') {
    queries.push(col.where('active', '==', true).where('role', 'in', ['owner', 'both']).get());
  } else if (audience === 'contractors') {
    queries.push(col.where('active', '==', true).where('role', 'in', ['contractor', 'both']).get());
  }

  if (target.ownerId) {
    queries.push(col.where('active', '==', true).where('ownerId', '==', String(target.ownerId)).get());
  }
  if (target.rncDigits) {
    const rnc = cleanDigits(target.rncDigits);
    if (rnc) queries.push(col.where('active', '==', true).where('rncDigits', '==', rnc).get());
  }
  if (target.phoneDigits) {
    const ph = cleanDigits(target.phoneDigits);
    if (ph) queries.push(col.where('active', '==', true).where('phoneDigits', '==', ph).get());
  }
  if (target.bookingId) {
    queries.push(col.where('active', '==', true).where('bookingIds', 'array-contains', String(target.bookingId)).get());
  }

  const snaps = await Promise.all(queries.map((q) => q.catch(() => null)));
  for (const snap of snaps) {
    if (!snap || !snap.docs) continue;
    for (const doc of snap.docs) {
      const d = doc.data();
      if (d && d.token && d.active !== false) {
        tokens.add(d.token);
      }
    }
  }

  return Array.from(tokens);
}

async function sendPushToAudience(db, target, notification, messagingClient = null) {
  const tokens = await resolveTargetTokens(db, target);
  return sendPushToTokens(db, tokens, notification, messagingClient);
}

/* ============================================================================
 * EVENTOS DE NEGOCIO — GREEN MILE CONSTRUCTION RD
 * ============================================================================ */

async function notifyPushBookingCreated(db, bookingId, booking) {
  const shortId = String(bookingId || booking.id || '').slice(-6);
  const title = `🚜 Nueva Reserva #GM-${shortId}`;
  const body = `${booking.renter || 'Cliente'} reservó ${booking.title || 'equipo'} (${booking.city || 'RD'}) • ${fmtRD(booking.total)}`;

  const adminRes = await sendPushToAudience(db, { audience: 'admins' }, {
    title,
    body,
    url: '/admin.html',
    type: 'booking_created',
    tag: `booking-${shortId}`,
    data: { bookingId: String(bookingId) }
  });

  let ownerRes = { sent: 0, skipped: true };
  if (booking.ownerId || booking.ownerPhone) {
    ownerRes = await sendPushToAudience(
      db,
      { ownerId: booking.ownerId || '', phoneDigits: booking.ownerPhone || '' },
      {
        title: `✅ Tu equipo fue reservado (#GM-${shortId})`,
        body: `${booking.title || 'Equipo'} • ${booking.qty || 1} ${booking.unitLabel || 'días'} en ${booking.city || 'RD'}`,
        url: '/index.html?tab=profile',
        type: 'owner_booking_created',
        tag: `owner-booking-${shortId}`,
        data: { bookingId: String(bookingId) }
      }
    );
  }

  return { admin: adminRes, owner: ownerRes };
}

async function notifyPushBookingStatus(db, bookingId, before, after) {
  const shortId = String(bookingId || after.id || '').slice(-6);
  const stageChanged = before.stage !== after.stage;
  const paymentChanged = before.paymentStatus !== after.paymentStatus && after.paymentStatus === 'paid';
  const ecfIssued = !before.encfNumber && Boolean(after.encfNumber);

  if (!stageChanged && !paymentChanged && !ecfIssued) {
    return { skipped: true };
  }

  let title = `Actualización Orden #GM-${shortId}`;
  let body = `${after.title || 'Tu equipo'} — Estado actualizado.`;
  let url = `/tracking.html?booking=${encodeURIComponent(String(bookingId))}`;

  if (after.stage === 'cancelled') {
    title = `❌ Orden #GM-${shortId} Cancelada`;
    body = `${after.title || 'Reserva'} fue cancelada.${after.creditNoteEncf ? ` Nota de Crédito ${after.creditNoteEncf}.` : ''}`;
    url = '/index.html?tab=profile';
  } else if (ecfIssued) {
    title = `🧾 Factura e-CF ${after.encfNumber} Emitida`;
    body = `Tu comprobante fiscal para ${after.title || 'tu alquiler'} (${fmtRD(after.total)}) ya está disponible.`;
    url = `/contrato.html?booking=${encodeURIComponent(String(bookingId))}`;
  } else if (paymentChanged) {
    title = `💳 Pago Confirmado #GM-${shortId}`;
    body = `Recibimos tu pago de ${fmtRD(after.total)} por ${after.title || 'tu equipo'}. Preparando despacho.`;
  } else if (stageChanged) {
    const stageLabels = {
      pending_verification: 'En verificación de pago',
      confirmed: 'Reserva confirmada y lista para despacho',
      invoiced_dispatched: 'Facturada y en ruta a obra',
      completed: 'Servicio completado'
    };
    title = `📋 Orden #GM-${shortId}: ${stageLabels[after.stage] || after.stage}`;
    body = `${after.title || 'Equipo'} (${after.city || 'RD'})`;
  }

  return sendPushToAudience(
    db,
    {
      bookingId: String(bookingId),
      rncDigits: after.renterRnc || '',
      phoneDigits: after.renterPhone || ''
    },
    {
      title,
      body,
      url,
      type: 'booking_status',
      tag: `booking-status-${shortId}`,
      data: { bookingId: String(bookingId), stage: after.stage || '' }
    }
  );
}

async function notifyPushTrackingStatus(db, bookingId, prevStatus, nextData) {
  const status = String(nextData.status || '');
  if (!status || status === prevStatus) return { skipped: true };

  const shortId = String(bookingId).slice(-6);
  const machine = nextData.equipmentTitle || nextData.title || `Orden #GM-${shortId}`;
  const etaPart = nextData.etaMinutes ? ` • ETA ~${Math.round(nextData.etaMinutes)} min` : '';

  const statusMap = {
    en_route: {
      title: `🚚 ¡Tu maquinaria salió hacia la obra!`,
      body: `${machine} va en camino${etaPart}. Toca para ver el GPS en vivo.`
    },
    arrived: {
      title: `📍 ¡Tu equipo llegó a la obra!`,
      body: `${machine} (#GM-${shortId}) acaba de llegar al punto de entrega.`
    },
    operating: {
      title: `⚙️ Equipo en operación`,
      body: `${machine} (#GM-${shortId}) inició labores en obra.`
    },
    completed: {
      title: `✅ Servicio completado (#GM-${shortId})`,
      body: `${machine} finalizó el servicio. ¡Gracias por confiar en Green Mile RD!`
    }
  };

  const msg = statusMap[status];
  if (!msg) return { skipped: true };

  const url = `/tracking.html?booking=${encodeURIComponent(String(bookingId))}`;

  const renterRes = await sendPushToAudience(
    db,
    { bookingId: String(bookingId) },
    {
      title: msg.title,
      body: msg.body,
      url,
      type: 'tracking_status',
      tag: `tracking-${shortId}`,
      data: { bookingId: String(bookingId), status }
    }
  );

  let adminRes = { sent: 0, skipped: true };
  if (status === 'arrived' || status === 'completed') {
    adminRes = await sendPushToAudience(
      db,
      { audience: 'admins' },
      {
        title: `🛰️ Tracking #GM-${shortId}: ${status === 'arrived' ? 'Llegó a obra' : 'Completado'}`,
        body: `${machine} actualizó estado a ${status}.`,
        url,
        type: 'admin_tracking_status',
        tag: `admin-tracking-${shortId}`,
        data: { bookingId: String(bookingId), status }
      }
    );
  }

  return { renter: renterRes, admin: adminRes };
}

async function notifyPushImportEvent(db, reqId, before, after) {
  const shortId = String(reqId).slice(-6);
  const part = after.partTitle || 'Repuesto internacional';

  if (!before) {
    return sendPushToAudience(
      db,
      { audience: 'admins' },
      {
        title: `🌍 Nueva Solicitud de Importación #${shortId}`,
        body: `${after.requesterName || 'Cliente'} solicita ${part} (${after.machineBrand || ''})`,
        url: '/admin.html',
        type: 'import_created',
        tag: `import-${shortId}`,
        data: { reqId: String(reqId) }
      }
    );
  }

  if (before.stage !== after.stage && after.stage) {
    return sendPushToAudience(
      db,
      {
        ownerId: after.requesterOwnerId || '',
        phoneDigits: after.requesterPhone || '',
        rncDigits: after.requesterRnc || ''
      },
      {
        title: `📦 Actualización de Importación #${shortId}`,
        body: `${part} avanzó a etapa: ${after.stageLabel || after.stage}`,
        url: '/index.html?tab=profile',
        type: 'import_stage',
        tag: `import-stage-${shortId}`,
        data: { reqId: String(reqId), stage: after.stage }
      }
    );
  }

  return { skipped: true };
}

async function notifyPushProductChat(db, msgId, chat) {
  return sendPushToAudience(
    db,
    { audience: 'admins', ownerId: chat.ownerId || '' },
    {
      title: `💬 Nuevo mensaje de ${chat.senderName || 'Cliente'}`,
      body: `${chat.itemTitle ? `[${chat.itemTitle}] ` : ''}${String(chat.message || '').slice(0, 140)}`,
      url: '/index.html?tab=profile',
      type: 'product_chat',
      tag: `chat-${String(chat.itemId || msgId).slice(-8)}`,
      data: { msgId: String(msgId), itemId: String(chat.itemId || '') }
    }
  );
}

async function notifyPushOwnerSettlement(db, booking) {
  const shortId = String(booking.id || '').slice(-6);
  const st = booking.settlement || {};
  return sendPushToAudience(
    db,
    { ownerId: booking.ownerId || '', phoneDigits: booking.ownerPhone || '' },
    {
      title: `💸 Liquidación Transferida #GM-${shortId}`,
      body: `Transferimos ${fmtRD(st.ownerNetTransfer)} por ${booking.title || 'tu equipo'} (Ref. ${st.transferRef || 'OK'}).`,
      url: '/index.html?tab=profile',
      type: 'owner_settlement',
      tag: `settlement-${shortId}`,
      data: { bookingId: String(booking.id || '') }
    }
  );
}

module.exports = {
  PUSH_COLLECTION,
  ANDROID_CHANNEL_ID,
  hashTokenId,
  buildMulticastPayload,
  registerPushToken,
  unregisterPushToken,
  sendPushToTokens,
  resolveTargetTokens,
  sendPushToAudience,
  notifyPushBookingCreated,
  notifyPushBookingStatus,
  notifyPushTrackingStatus,
  notifyPushImportEvent,
  notifyPushProductChat,
  notifyPushOwnerSettlement
};
