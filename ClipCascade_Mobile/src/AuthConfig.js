export const hasApiKey = data => {
  return Boolean(String(data?.api_key || '').trim());
};

// A previously signed-in client keeps an API key (enrolled) or a CSRF token
// (cookie login); sign-out and a confirmed rejection clear both. Only such a
// client may carry on offline when the server cannot be reached.
export const hasStoredSession = data =>
  hasApiKey(data) || Boolean(String(data?.csrf_token || '').trim());

export const clearRejectedApiAuth = data => ({
  ...data,
  api_key: '',
  api_client_id: '',
  api_client_name: '',
  csrf_token: '',
  hashed_password: '',
});

export const buildAuthHeaders = (data, cookieHeader = '') => {
  const apiKey = String(data?.api_key || '').trim();
  if (apiKey) {
    return { 'X-ClipCascade-Api-Key': apiKey };
  }

  if (cookieHeader) {
    return { Cookie: cookieHeader };
  }

  return {};
};

export const buildStompConnectHeaders = data => {
  const apiKey = String(data?.api_key || '').trim();
  if (apiKey) {
    return { 'x-clipcascade-api-key': apiKey };
  }

  return {};
};

export const buildWebSocketOptions = data => {
  const headers = buildAuthHeaders(data);
  if (Object.keys(headers).length === 0) {
    return undefined;
  }

  return { headers };
};
