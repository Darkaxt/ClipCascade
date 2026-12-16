export const DEFAULT_HEALTH_CHECK_ATTEMPTS = 80;
export const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 250;

export const SERVICE_UNRESPONSIVE_MESSAGE =
  '⚠️ Foreground service did not respond; tap Start or Restart Service';

export const getStartupServiceState = (
  wsIsRunning,
  foregroundServiceIsActive,
) => {
  if (wsIsRunning !== 'true') {
    return {
      wsIsRunningForUi: 'false',
      shouldPersistWsIsRunning: false,
      missedHeartbeat: false,
      statusMessage: '',
    };
  }

  if (foregroundServiceIsActive) {
    return {
      wsIsRunningForUi: 'true',
      shouldPersistWsIsRunning: false,
      missedHeartbeat: false,
      statusMessage: '',
    };
  }

  return {
    wsIsRunningForUi: 'false',
    shouldPersistWsIsRunning: false,
    missedHeartbeat: true,
    statusMessage: SERVICE_UNRESPONSIVE_MESSAGE,
  };
};

export const shouldPersistStoppedStateAfterSessionValidation =
  startupServiceState => startupServiceState?.missedHeartbeat !== true;

export const shouldAutoRecoverForegroundService = startupServiceState =>
  startupServiceState?.missedHeartbeat === true;

export const resolveClipboardLimit = (value, serverMaxSize) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed === 0) {
    return serverMaxSize;
  }
  return parsed;
};

export const normalizeBooleanText = (value, fallback = 'false') => {
  if (value === 'true' || value === 'false') {
    return value;
  }
  return fallback;
};

export const normalizeRuntimeSettings = (
  currentSettings,
  latestSettings,
  serverMaxSize,
) => ({
  enable_shizuku_clipboard_backend: normalizeBooleanText(
    latestSettings.enable_shizuku_clipboard_backend,
    currentSettings.enable_shizuku_clipboard_backend || 'false',
  ),
  enable_image_sharing: normalizeBooleanText(
    latestSettings.enable_image_sharing,
    currentSettings.enable_image_sharing,
  ),
  enable_file_sharing: normalizeBooleanText(
    latestSettings.enable_file_sharing,
    currentSettings.enable_file_sharing,
  ),
  enable_websocket_status_notification: normalizeBooleanText(
    latestSettings.enable_websocket_status_notification,
    currentSettings.enable_websocket_status_notification,
  ),
  max_clipboard_size_local_limit_bytes: resolveClipboardLimit(
    latestSettings.max_clipboard_size_local_limit_bytes,
    serverMaxSize,
  ),
});

export const shouldRestartDisconnectedStomp = ({
  connected,
  active,
  disconnectedSince,
  lastRecoveryAt,
  now,
  recoveryIntervalMs,
}) => {
  if (connected || disconnectedSince == null) {
    return false;
  }

  if (!active) {
    return true;
  }

  const recoveryAnchor = Math.max(disconnectedSince, lastRecoveryAt || 0);
  return now - recoveryAnchor >= recoveryIntervalMs;
};

export const probeForegroundService = async ({
  setData,
  getData,
  attempts = DEFAULT_HEALTH_CHECK_ATTEMPTS,
  intervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS,
}) => {
  await setData('echo', 'ping');

  let remaining = attempts;
  while (remaining > 0) {
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    const echo = await getData('echo');
    if (echo === 'pong') {
      return true;
    }
    remaining--;
  }

  return false;
};

// Session validation has three outcomes. Only a confirmed rejection may clear
// stored credentials or stop sync; a timeout, network failure or server error
// says nothing about the session and must keep everything as it is.
export const SESSION_STATE = Object.freeze({
  VALID: 'valid',
  REJECTED: 'rejected',
  UNKNOWN: 'unknown',
});

// The server redirects an unauthenticated request to its own /login page;
// fetch follows the redirect, so the final URL tells a logged-out session
// apart from any other unexpected reply (a 204, a maintenance page, or a
// proxy's sign-in page on another host, which says nothing about this
// server's session). React Native's URL has no host getter, so parse here.
const ABSOLUTE_URL = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i;
const DEFAULT_PORTS = { http: '80', https: '443' };

const splitUrl = url => {
  const match = typeof url === 'string' ? ABSOLUTE_URL.exec(url.trim()) : null;
  if (!match) {
    return null;
  }
  const scheme = match[1].toLowerCase();
  const hostPort = match[2].slice(match[2].lastIndexOf('@') + 1).toLowerCase();
  const portMatch = /^(.*?)(?::(\d*))?$/.exec(hostPort);
  const port = portMatch[2] || DEFAULT_PORTS[scheme] || '';
  return {
    origin: `${scheme}://${portMatch[1]}:${port}`,
    path: match[3].replace(/\/+$/, ''),
  };
};

export const isLoginPageUrl = (url, serverUrl) => {
  const target = splitUrl(url);
  const server = splitUrl(serverUrl);
  return Boolean(
    target &&
      server &&
      target.origin === server.origin &&
      target.path === `${server.path}/login`,
  );
};

// The server answers a cookie logout by redirecting to /login?logout, which
// fetch follows (HTTP 200); an API-style client may get a 204 instead.
export const isLogoutSuccess = ({ ok, status, url, serverUrl }) =>
  status === 204 ||
  Boolean(
    ok &&
      isLoginPageUrl(url, serverUrl) &&
      /[?&]logout(?:[=&#]|$)/.test(url),
  );

// fetch follows redirects, so a reply whose final URL is on another origin
// came from something else (a proxy's sign-in or refusal page). Its status
// says nothing about this server's session.
const isForeignUrl = (url, serverUrl) => {
  const target = splitUrl(url);
  const server = splitUrl(serverUrl);
  return Boolean(target && server && target.origin !== server.origin);
};

export const classifySessionResponse = ({ ok, status, body, url, serverUrl }) => {
  if (isForeignUrl(url, serverUrl)) {
    return SESSION_STATE.UNKNOWN;
  }
  if (ok && body === 'OK') {
    return SESSION_STATE.VALID;
  }
  if (status === 401 || status === 403 || isLoginPageUrl(url, serverUrl)) {
    return SESSION_STATE.REJECTED;
  }
  return SESSION_STATE.UNKNOWN;
};
