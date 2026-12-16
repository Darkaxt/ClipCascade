import {
  getStartupServiceState,
  resolveClipboardLimit,
  normalizeRuntimeSettings,
  shouldAutoRecoverForegroundService,
  shouldPersistStoppedStateAfterSessionValidation,
  shouldRestartDisconnectedStomp,
  SESSION_STATE,
  classifySessionResponse,
  isLoginPageUrl,
  isLogoutSuccess,
} from '../ServiceHealth';

describe('service health decisions', () => {
  test('does not persist a stop command after a missed startup heartbeat', () => {
    const state = getStartupServiceState('true', false);

    expect(state.wsIsRunningForUi).toBe('false');
    expect(state.shouldPersistWsIsRunning).toBe(false);
    expect(state.missedHeartbeat).toBe(true);
    expect(state.statusMessage).toContain('did not respond');
    expect(shouldPersistStoppedStateAfterSessionValidation(state)).toBe(false);
    expect(shouldAutoRecoverForegroundService(state)).toBe(true);
  });

  test('keeps a running service marked as running after a successful heartbeat', () => {
    const state = getStartupServiceState('true', true);

    expect(state.wsIsRunningForUi).toBe('true');
    expect(state.shouldPersistWsIsRunning).toBe(false);
    expect(state.missedHeartbeat).toBe(false);
    expect(state.statusMessage).toBe('');
    expect(shouldPersistStoppedStateAfterSessionValidation(state)).toBe(true);
    expect(shouldAutoRecoverForegroundService(state)).toBe(false);
  });
});

describe('runtime settings normalization', () => {
  test('uses the server max size when local limit is zero or invalid', () => {
    expect(resolveClipboardLimit('0', 268435456)).toBe(268435456);
    expect(resolveClipboardLimit('', 268435456)).toBe(268435456);
    expect(resolveClipboardLimit('not-a-number', 268435456)).toBe(268435456);
  });

  test('updates mutable service settings from async-storage values', () => {
    const current = {
      enable_shizuku_clipboard_backend: 'false',
      enable_image_sharing: 'true',
      enable_file_sharing: 'true',
      enable_websocket_status_notification: 'false',
      max_clipboard_size_local_limit_bytes: 1048576,
    };

    expect(
      normalizeRuntimeSettings(
        current,
        {
          enable_shizuku_clipboard_backend: 'true',
          enable_image_sharing: 'false',
          enable_file_sharing: 'true',
          enable_websocket_status_notification: 'true',
          max_clipboard_size_local_limit_bytes: '0',
        },
        268435456,
      ),
    ).toEqual({
      enable_shizuku_clipboard_backend: 'true',
      enable_image_sharing: 'false',
      enable_file_sharing: 'true',
      enable_websocket_status_notification: 'true',
      max_clipboard_size_local_limit_bytes: 268435456,
    });
  });
});

describe('STOMP connection recovery', () => {
  test('restarts an inactive disconnected client immediately', () => {
    expect(
      shouldRestartDisconnectedStomp({
        connected: false,
        active: false,
        disconnectedSince: 1000,
        lastRecoveryAt: 0,
        now: 1001,
        recoveryIntervalMs: 60000,
      }),
    ).toBe(true);
  });

  test('restarts a stalled active client after the recovery heartbeat', () => {
    expect(
      shouldRestartDisconnectedStomp({
        connected: false,
        active: true,
        disconnectedSince: 1000,
        lastRecoveryAt: 0,
        now: 61000,
        recoveryIntervalMs: 60000,
      }),
    ).toBe(true);
  });

  test('leaves connected and recently retrying clients alone', () => {
    const base = {
      disconnectedSince: 1000,
      lastRecoveryAt: 0,
      recoveryIntervalMs: 60000,
    };

    expect(
      shouldRestartDisconnectedStomp({
        ...base,
        connected: true,
        active: true,
        now: 61000,
      }),
    ).toBe(false);
    expect(
      shouldRestartDisconnectedStomp({
        ...base,
        connected: false,
        active: true,
        now: 60999,
      }),
    ).toBe(false);
  });

  test('spaces forced recovery attempts by the heartbeat interval', () => {
    expect(
      shouldRestartDisconnectedStomp({
        connected: false,
        active: true,
        disconnectedSince: 1000,
        lastRecoveryAt: 61000,
        now: 120999,
        recoveryIntervalMs: 60000,
      }),
    ).toBe(false);
  });
});

const SERVER = 'https://cc.example.test';

describe('session validation outcome', () => {
  test('only a confirmed rejection may clear credentials', () => {
    expect(classifySessionResponse({ ok: true, status: 200, body: 'OK' })).toBe(SESSION_STATE.VALID);
    expect(classifySessionResponse({ ok: false, status: 401, body: '' })).toBe(SESSION_STATE.REJECTED);
    expect(classifySessionResponse({ ok: false, status: 403, body: '' })).toBe(SESSION_STATE.REJECTED);
    // An expired cookie session is redirected to the login page.
    expect(
      classifySessionResponse({ ok: true, status: 200, body: '<html>', url: 'https://cc.example.test/login', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.REJECTED);
    expect(
      classifySessionResponse({ ok: true, status: 200, body: '<html>', url: 'https://cc.example.test/login?expired', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.REJECTED);
    // Any other unexpected reply says nothing about the session.
    expect(
      classifySessionResponse({ ok: true, status: 200, body: '<html>', url: 'https://cc.example.test/validate-session', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.UNKNOWN);
    expect(
      classifySessionResponse({ ok: true, status: 204, body: '', url: 'https://cc.example.test/validate-session', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.UNKNOWN);
    expect(
      classifySessionResponse({ ok: true, status: 200, body: '', url: 'https://cc.example.test/loginhelp', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.UNKNOWN);
    expect(classifySessionResponse({ ok: false, status: 502, body: '' })).toBe(SESSION_STATE.UNKNOWN);
    expect(classifySessionResponse({ ok: false, status: 503, body: '' })).toBe(SESSION_STATE.UNKNOWN);
  });

  test('only the server own login page means a rejected session', () => {
    // A proxy's sign-in page on another host, or a maintenance page.
    expect(
      classifySessionResponse({ ok: true, status: 200, body: '<html>', url: 'https://proxy.example.test/login', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.UNKNOWN);
    expect(
      classifySessionResponse({ ok: true, status: 200, body: '<html>', url: 'https://cc.example.test/maintenance', serverUrl: SERVER }),
    ).toBe(SESSION_STATE.UNKNOWN);
    // Whatever the status, a reply from another origin is not this server's.
    for (const [ok, status, body] of [[true, 200, 'OK'], [false, 401, ''], [false, 403, '']]) {
      expect(
        classifySessionResponse({ ok, status, body, url: 'https://proxy.example.test/login', serverUrl: SERVER }),
      ).toBe(SESSION_STATE.UNKNOWN);
    }
    // This server's own endpoint refusing the session is a rejection.
    for (const status of [401, 403]) {
      expect(
        classifySessionResponse({ ok: false, status, body: '', url: 'https://cc.example.test/validate-session', serverUrl: SERVER }),
      ).toBe(SESSION_STATE.REJECTED);
    }
    expect(isLoginPageUrl('http://cc.example.test/login', SERVER)).toBe(false);
    expect(isLoginPageUrl('https://cc.example.test:8443/login', SERVER)).toBe(false);
    expect(isLoginPageUrl('https://CC.example.test:443/login/', SERVER)).toBe(true);
    // A server under a base path redirects to its own base-relative login.
    expect(isLoginPageUrl('https://cc.example.test/cc/login?expired', 'https://cc.example.test/cc/')).toBe(true);
    expect(isLoginPageUrl('https://cc.example.test/login', 'https://cc.example.test/cc')).toBe(false);
    expect(isLoginPageUrl('https://cc.example.test/login', '')).toBe(false);
  });

  test('a cookie logout redirected to /login?logout is a success', () => {
    expect(isLogoutSuccess({ ok: true, status: 200, url: 'https://cc.example.test/login?logout', serverUrl: SERVER })).toBe(true);
    expect(isLogoutSuccess({ ok: true, status: 204, url: '', serverUrl: SERVER })).toBe(true);
    expect(isLogoutSuccess({ ok: true, status: 200, url: 'https://cc.example.test/login', serverUrl: SERVER })).toBe(false);
    expect(isLogoutSuccess({ ok: false, status: 403, url: 'https://cc.example.test/logout', serverUrl: SERVER })).toBe(false);
  });
});
