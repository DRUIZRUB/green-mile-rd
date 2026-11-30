/* Green Mile Construction RD — Notificaciones Push (Teléfono Nativo Android/iOS + Web/PWA Fuera de Pantalla) */
(function (global) {
  'use strict';

  const TOKEN_STORAGE_KEY = 'gm_rd_push_token_v1';
  const ENABLED_STORAGE_KEY = 'gm_rd_push_enabled_v1';
  const VAPID_STORAGE_KEY = 'gm_rd_fcm_vapid_key_v1';
  const ANDROID_CHANNEL_ID = 'green_mile_alerts';

  let currentToken = '';
  let nativeListenersBound = false;
  let webForegroundBound = false;
  let cachedVapidKey = '';

  try {
    currentToken = localStorage.getItem(TOKEN_STORAGE_KEY) || '';
    cachedVapidKey = localStorage.getItem(VAPID_STORAGE_KEY) || '';
  } catch (_) {}

  function isNative() {
    return Boolean(global.GM_NATIVE && typeof global.GM_NATIVE.isNativeApp === 'function' && global.GM_NATIVE.isNativeApp());
  }

  function getNativePushPlugin() {
    const cap = global.Capacitor;
    if (!cap || !isNative()) return null;
    if (cap.Plugins && cap.Plugins.PushNotifications) return cap.Plugins.PushNotifications;
    if (typeof cap.registerPlugin === 'function') {
      try { return cap.registerPlugin('PushNotifications'); } catch (_) {}
    }
    return null;
  }

  function getPlatformType() {
    if (isNative()) {
      const p = (global.GM_NATIVE && global.GM_NATIVE.getPlatform ? global.GM_NATIVE.getPlatform() : '').toLowerCase();
      if (p === 'ios') return 'ios';
      return 'android';
    }
    return 'web';
  }

  function isIosBrowserWithoutPwa() {
    if (isNative()) return false;
    const ua = (navigator.userAgent || '').toLowerCase();
    const isIos = /iphone|ipad|ipod/.test(ua);
    const isStandalone = Boolean(
      (global.matchMedia && global.matchMedia('(display-mode: standalone)').matches) ||
      navigator.standalone === true
    );
    return isIos && !isStandalone;
  }

  function isSupported() {
    if (isNative()) return Boolean(getNativePushPlugin());
    if (typeof global.Notification === 'undefined') return false;
    if (!('serviceWorker' in navigator)) return false;
    if (!global.isSecureContext && global.location.hostname !== 'localhost') return false;
    return true;
  }

  async function sha256Hex(str) {
    const raw = String(str || '');
    if (global.crypto && global.crypto.subtle) {
      const buf = new TextEncoder().encode(raw);
      const digest = await global.crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    }
    let h = 0;
    for (let i = 0; i < raw.length; i++) {
      h = ((h << 5) - h) + raw.charCodeAt(i);
      h |= 0;
    }
    return 'tk_' + Math.abs(h).toString(16);
  }

  function getDeviceLabel() {
    const p = getPlatformType();
    const ua = navigator.userAgent || '';
    if (p === 'android') return 'App Android (Capacitor)';
    if (p === 'ios') return 'App iOS (Capacitor)';
    if (/iphone|ipad/i.test(ua)) return 'iPhone/iPad PWA';
    if (/android/i.test(ua)) return 'Android Web/PWA';
    return 'Navegador Web';
  }

  function getStoredVapidKey() {
    if (cachedVapidKey) return cachedVapidKey;
    try {
      const fromLs = localStorage.getItem(VAPID_STORAGE_KEY);
      if (fromLs) {
        cachedVapidKey = fromLs.trim();
        return cachedVapidKey;
      }
      const adminCfgRaw = localStorage.getItem('gm_rd_admin_config_v1');
      if (adminCfgRaw) {
        const parsed = JSON.parse(adminCfgRaw);
        if (parsed && parsed.fcmVapidKey) {
          cachedVapidKey = String(parsed.fcmVapidKey).trim();
          return cachedVapidKey;
        }
      }
    } catch (_) {}
    return '';
  }

  async function resolveVapidKey() {
    const localKey = getStoredVapidKey();
    if (localKey) return localKey;

    // Cargar desde Firestore admin_config/main si el admin la configuró
    try {
      if (global.firebase && global.firebase.apps && global.firebase.apps.length && typeof global.firebase.firestore === 'function') {
        const snap = await global.firebase.firestore().collection('admin_config').doc('main').get();
        if (snap.exists && snap.data().fcmVapidKey) {
          const key = String(snap.data().fcmVapidKey).trim();
          if (key) {
            cachedVapidKey = key;
            try { localStorage.setItem(VAPID_STORAGE_KEY, key); } catch (_) {}
            return key;
          }
        }
      }
    } catch (_) {}

    return '';
  }

  function setVapidKey(key) {
    cachedVapidKey = String(key || '').trim();
    try {
      if (cachedVapidKey) localStorage.setItem(VAPID_STORAGE_KEY, cachedVapidKey);
      else localStorage.removeItem(VAPID_STORAGE_KEY);
    } catch (_) {}
  }

  function collectContext(overrides = {}) {
    const owner = (global.GM_FIREBASE && typeof global.GM_FIREBASE.getCurrentOwner === 'function')
      ? global.GM_FIREBASE.getCurrentOwner()
      : null;
    const guestBookings = (global.GM_FIREBASE && typeof global.GM_FIREBASE.getGuestBookingIds === 'function')
      ? global.GM_FIREBASE.getGuestBookingIds()
      : [];

    const extraBookingIds = Array.isArray(overrides.bookingIds)
      ? overrides.bookingIds
      : (overrides.bookingId ? [String(overrides.bookingId)] : []);

    // Detectar booking en la URL actual (ej. tracking.html?booking=123)
    try {
      const params = new URLSearchParams(global.location.search || '');
      const urlBooking = params.get('booking') || params.get('id');
      if (urlBooking) extraBookingIds.push(urlBooking);
    } catch (_) {}

    const bookingIds = Array.from(new Set([...guestBookings, ...extraBookingIds].map(String).filter(Boolean))).slice(0, 60);
    const isAdmin = Boolean(overrides.isAdmin || overrides.role === 'admin');
    const role = isAdmin ? 'admin' : (overrides.role || (owner && owner.role) || 'guest');

    return {
      platform: getPlatformType(),
      role,
      isAdmin,
      ownerId: overrides.ownerId || (owner && owner.id) || '',
      rncDigits: String(overrides.rncDigits || (owner && (owner.rncDigits || owner.rnc)) || '').replace(/\D/g, ''),
      phoneDigits: String(overrides.phoneDigits || (owner && (owner.phoneDigits || owner.phone)) || '').replace(/\D/g, ''),
      bookingIds,
      deviceLabel: getDeviceLabel(),
      adminPin: overrides.adminPin || null
    };
  }

  /**
   * Sincroniza el token actual con Cloud Functions (/api/push/register) y/o Firestore (push_tokens).
   */
  async function syncTokenToBackend(token, overrides = {}) {
    if (!token) return { ok: false, error: 'Sin token de dispositivo.' };
    const ctx = collectContext(overrides);

    // 1. Intentar vía Cloud Functions API (requerido para isAdmin=true y recomendado siempre)
    let apiRes = null;
    if (global.GM_API && typeof global.GM_API.registerPushToken === 'function') {
      apiRes = await global.GM_API.registerPushToken(Object.assign({ token }, ctx));
      if (apiRes && apiRes.ok) {
        return apiRes;
      }
    }

    // 2. Fallback directo a Firestore para usuarios no-admin si Cloud Functions aún no está desplegado
    if (!ctx.isAdmin && global.firebase && global.firebase.apps && global.firebase.apps.length && typeof global.firebase.firestore === 'function') {
      try {
        const db = global.firebase.firestore();
        const docId = await sha256Hex(token);
        const docPayload = {
          token,
          platform: ctx.platform,
          role: ctx.role,
          isAdmin: false,
          ownerId: ctx.ownerId,
          rncDigits: ctx.rncDigits,
          phoneDigits: ctx.phoneDigits,
          deviceLabel: ctx.deviceLabel,
          active: true,
          updatedAt: global.firebase.firestore.FieldValue.serverTimestamp()
        };
        if (ctx.bookingIds.length) {
          docPayload.bookingIds = global.firebase.firestore.FieldValue.arrayUnion(...ctx.bookingIds);
        }
        await db.collection('push_tokens').doc(docId).set(docPayload, { merge: true });
        return { ok: true, id: docId, via: 'firestore' };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'No se pudo guardar el token push.' };
      }
    }

    return apiRes || { ok: false, error: 'Backend de notificaciones no disponible.' };
  }

  /**
   * Banner flotante en primer plano cuando llega un push con la app abierta.
   */
  function showForegroundBanner({ title, body, url }) {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById('gmPushBanner');
    if (existing) existing.remove();

    const banner = document.createElement('div');
    banner.id = 'gmPushBanner';
    banner.setAttribute('role', 'alert');
    banner.style.cssText = [
      'position:fixed',
      'top:max(14px, env(safe-area-inset-top, 14px))',
      'left:50%',
      'transform:translateX(-50%)',
      'z-index:99999',
      'width:min(92vw, 420px)',
      'background:#0D223A',
      'color:#FFFFFF',
      'border:1px solid rgba(253,186,116,0.45)',
      'border-radius:14px',
      'padding:12px 14px',
      'box-shadow:0 16px 36px rgba(13,34,58,0.38)',
      'display:flex',
      'align-items:flex-start',
      'gap:10px',
      'cursor:pointer',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif'
    ].join(';');

    const icon = document.createElement('div');
    icon.textContent = '🔔';
    icon.style.cssText = 'font-size:20px; line-height:1.1; flex-shrink:0;';

    const textWrap = document.createElement('div');
    textWrap.style.cssText = 'flex:1; min-width:0;';

    const titleEl = document.createElement('div');
    titleEl.textContent = title || 'Green Mile RD';
    titleEl.style.cssText = 'font-size:13.5px; font-weight:800; color:#FDBA74; margin-bottom:2px;';

    const bodyEl = document.createElement('div');
    bodyEl.textContent = body || '';
    bodyEl.style.cssText = 'font-size:12.5px; color:#E2E8F0; line-height:1.35;';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Cerrar notificación');
    closeBtn.style.cssText = 'background:transparent; border:none; color:#94A3B8; font-size:20px; line-height:1; cursor:pointer; padding:0 2px;';
    closeBtn.onclick = (ev) => {
      ev.stopPropagation();
      banner.remove();
    };

    textWrap.appendChild(titleEl);
    textWrap.appendChild(bodyEl);
    banner.appendChild(icon);
    banner.appendChild(textWrap);
    banner.appendChild(closeBtn);

    banner.onclick = () => {
      banner.remove();
      if (url) navigateToPushUrl(url);
    };

    document.body.appendChild(banner);
    setTimeout(() => {
      if (banner.parentNode) banner.remove();
    }, 7500);
  }

  function navigateToPushUrl(rawUrl) {
    if (!rawUrl) return;
    try {
      const target = new URL(rawUrl, global.location.origin);
      if (target.origin === global.location.origin) {
        global.location.href = target.pathname + target.search + target.hash;
      } else {
        global.location.href = target.href;
      }
    } catch (_) {
      global.location.href = rawUrl;
    }
  }

  /**
   * Activa notificaciones push en Capacitor nativo (Android/iOS).
   */
  async function enableNativePush(overrides = {}) {
    const Push = getNativePushPlugin();
    if (!Push) return { ok: false, error: 'Plugin nativo PushNotifications no disponible.' };

    // Crear canal Android de alta prioridad para pantalla bloqueada y sonido
    if (getPlatformType() === 'android' && typeof Push.createChannel === 'function') {
      await Push.createChannel({
        id: ANDROID_CHANNEL_ID,
        name: 'Alertas Green Mile RD',
        description: 'Reservas, tracking GPS en vivo, facturas e-CF e importaciones',
        importance: 5,
        visibility: 1,
        sound: 'default',
        vibration: true,
        lights: true,
        lightColor: '#B85A27'
      }).catch(() => {});
    }

    let perm = await Push.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') {
      perm = await Push.requestPermissions();
    }
    if (perm.receive !== 'granted') {
      return { ok: false, denied: true, error: 'Permiso de notificaciones denegado en el teléfono.' };
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      if (!nativeListenersBound) {
        nativeListenersBound = true;

        Push.addListener('registration', async (tokenObj) => {
          const tok = tokenObj && tokenObj.value ? String(tokenObj.value) : '';
          if (!tok) return finish({ ok: false, error: 'No se recibió token del dispositivo.' });
          currentToken = tok;
          try {
            localStorage.setItem(TOKEN_STORAGE_KEY, tok);
            localStorage.setItem(ENABLED_STORAGE_KEY, '1');
          } catch (_) {}
          const syncRes = await syncTokenToBackend(tok, overrides);
          global.dispatchEvent(new CustomEvent('gm-push-status-changed', { detail: getStatus() }));
          finish({ ok: true, token: tok, sync: syncRes });
        });

        Push.addListener('registrationError', (err) => {
          finish({ ok: false, error: (err && err.error) || 'Error registrando push nativo (verifica google-services.json / APNs).' });
        });

        Push.addListener('pushNotificationReceived', (notif) => {
          const data = (notif && notif.data) || {};
          showForegroundBanner({
            title: notif.title || data.title || 'Green Mile RD',
            body: notif.body || data.body || '',
            url: data.url || data.absoluteUrl || ''
          });
        });

        Push.addListener('pushNotificationActionPerformed', (action) => {
          const data = (action && action.notification && action.notification.data) || {};
          const url = data.url || data.absoluteUrl || '/index.html?tab=profile';
          navigateToPushUrl(url);
        });
      }

      Push.register().catch((err) => {
        finish({ ok: false, error: (err && err.message) || 'No se pudo registrar PushNotifications.' });
      });

      // Si ya teníamos token y el listener ya estaba vinculado, sincronizar de inmediato
      setTimeout(async () => {
        if (!settled && currentToken) {
          const syncRes = await syncTokenToBackend(currentToken, overrides);
          finish({ ok: true, token: currentToken, sync: syncRes });
        } else if (!settled) {
          finish({ ok: false, error: 'Tiempo agotado esperando token FCM nativo.' });
        }
      }, 10000);
    });
  }

  /**
   * Activa notificaciones push en navegador / PWA móvil (Android Chrome, iOS 16.4+ PWA, Desktop).
   */
  async function enableWebPush(overrides = {}) {
    if (isIosBrowserWithoutPwa()) {
      return {
        ok: false,
        iosInstallRequired: true,
        error: 'En iPhone/iPad debes tocar Compartir (⬆️) → "Añadir a pantalla de inicio" y abrir la app desde el ícono para activar notificaciones fuera de pantalla.'
      };
    }

    if (!isSupported()) {
      return { ok: false, error: 'Este navegador no soporta notificaciones push en segundo plano.' };
    }

    if (!global.firebase || typeof global.firebase.messaging !== 'function') {
      return { ok: false, error: 'SDK de Firebase Messaging no cargado en esta página.' };
    }

    const permission = await global.Notification.requestPermission();
    if (permission !== 'granted') {
      return { ok: false, denied: true, error: 'Permiso de notificaciones bloqueado. Actívalo en los ajustes del navegador.' };
    }

    const basePrefix = (global.GM_PAGE && global.GM_PAGE.basePrefix) || './';
    const swReg = await navigator.serviceWorker.register(`${basePrefix}firebase-messaging-sw.js`);
    await navigator.serviceWorker.ready;

    const vapidKey = overrides.vapidKey || (await resolveVapidKey());
    if (!vapidKey) {
      return {
        ok: false,
        missingVapidKey: true,
        error: 'Falta la clave pública Web Push (VAPID) de Firebase. Cópiala desde Firebase Console → Cloud Messaging → Web Push certificates y guárdala en Admin → Configuración.'
      };
    }

    const messaging = global.firebase.messaging();
    const token = await messaging.getToken({
      vapidKey,
      serviceWorkerRegistration: swReg
    });

    if (!token) {
      return { ok: false, error: 'No se pudo obtener el token FCM del navegador.' };
    }

    currentToken = token;
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
      localStorage.setItem(ENABLED_STORAGE_KEY, '1');
    } catch (_) {}

    if (!webForegroundBound) {
      webForegroundBound = true;
      messaging.onMessage((payload) => {
        const notif = (payload && payload.notification) || {};
        const data = (payload && payload.data) || {};
        showForegroundBanner({
          title: notif.title || data.title || 'Green Mile RD',
          body: notif.body || data.body || '',
          url: data.url || data.absoluteUrl || ''
        });
      });
    }

    const syncRes = await syncTokenToBackend(token, overrides);
    global.dispatchEvent(new CustomEvent('gm-push-status-changed', { detail: getStatus() }));
    return { ok: true, token, sync: syncRes };
  }

  async function enable(overrides = {}) {
    try {
      if (isNative()) {
        return await enableNativePush(overrides);
      }
      return await enableWebPush(overrides);
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Error activando notificaciones push.' };
    }
  }

  async function disable() {
    const tok = currentToken;
    currentToken = '';
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.setItem(ENABLED_STORAGE_KEY, '0');
    } catch (_) {}

    if (tok && global.GM_API && typeof global.GM_API.unregisterPushToken === 'function') {
      await global.GM_API.unregisterPushToken(tok).catch(() => {});
    }
    global.dispatchEvent(new CustomEvent('gm-push-status-changed', { detail: getStatus() }));
    return { ok: true };
  }

  /**
   * Re-sincroniza silenciosamente el token guardado cuando cambia la sesión,
   * se crea una reserva, se abre el tracking o se desbloquea Admin.
   */
  async function syncContext(overrides = {}) {
    if (!currentToken) return { ok: false, skipped: true };
    if (!isNative() && typeof global.Notification !== 'undefined' && global.Notification.permission !== 'granted') {
      return { ok: false, skipped: true };
    }
    return syncTokenToBackend(currentToken, overrides);
  }

  async function sendTestPush(opts = {}) {
    if (!currentToken && !opts.adminPin) {
      return { ok: false, error: 'Activa primero las notificaciones en este dispositivo.' };
    }
    if (!global.GM_API || typeof global.GM_API.sendTestPush !== 'function') {
      return { ok: false, error: 'Cliente API no disponible.' };
    }
    return global.GM_API.sendTestPush({
      token: currentToken || '',
      title: opts.title || '🔔 Prueba Green Mile RD',
      body: opts.body || 'Notificación push activa en tu teléfono y pantalla bloqueada.',
      url: opts.url || global.location.pathname + global.location.search,
      adminPin: opts.adminPin || null
    });
  }

  function getStatus() {
    const native = isNative();
    const perm = native
      ? (currentToken ? 'granted' : 'prompt')
      : (typeof global.Notification !== 'undefined' ? global.Notification.permission : 'unsupported');
    return {
      supported: isSupported(),
      iosInstallRequired: isIosBrowserWithoutPwa(),
      platform: getPlatformType(),
      permission: perm,
      enabled: Boolean(currentToken && (native || perm === 'granted')),
      hasToken: Boolean(currentToken),
      tokenPreview: currentToken ? `${currentToken.slice(0, 12)}…${currentToken.slice(-6)}` : '',
      hasVapidKey: Boolean(getStoredVapidKey())
    };
  }

  // Auto-enlazar listener de primer plano si el usuario ya concedió permiso anteriormente
  if (typeof global.addEventListener === 'function') {
    global.addEventListener('load', () => {
      if (currentToken && !isNative() && typeof global.Notification !== 'undefined' && global.Notification.permission === 'granted') {
        try {
          if (global.firebase && typeof global.firebase.messaging === 'function' && !webForegroundBound) {
            webForegroundBound = true;
            global.firebase.messaging().onMessage((payload) => {
              const notif = (payload && payload.notification) || {};
              const data = (payload && payload.data) || {};
              showForegroundBanner({
                title: notif.title || data.title || 'Green Mile RD',
                body: notif.body || data.body || '',
                url: data.url || data.absoluteUrl || ''
              });
            });
          }
        } catch (_) {}
        syncContext().catch(() => {});
      }
    });
  }

  global.GM_PUSH = {
    isSupported,
    isIosBrowserWithoutPwa,
    enable,
    disable,
    syncContext,
    sendTestPush,
    getStatus,
    setVapidKey,
    resolveVapidKey,
    showForegroundBanner
  };
})(window);
