// Restart a stompjs client with new heartbeat and retry settings.
//
// stompjs reads heartbeatIncoming at CONNECT and snapshots reconnectDelay in
// activate(), so new values only apply through a fresh activation. The old
// transport is always discarded with force: a graceful deactivate() waits for
// the broker's DISCONNECT receipt and the native close, which never arrive on
// a silently dead link and would stall the caller forever.
export const STOMP_RESTART_TIMEOUT_MS = 5000;

const withTimeout = (promise, timeoutMs) => {
  let timer;
  return Promise.race([
    promise,
    new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
};

export const restartStompClient = async (
  client,
  {
    heartbeatIncoming,
    reconnectDelay,
    isCancelled = () => false,
    timeoutMs = STOMP_RESTART_TIMEOUT_MS,
  } = {},
) => {
  if (heartbeatIncoming != null) {
    client.heartbeatIncoming = heartbeatIncoming;
  }
  if (reconnectDelay != null) {
    client.reconnectDelay = reconnectDelay;
  }
  const outcome = await withTimeout(
    Promise.resolve(client.deactivate({ force: true })),
    timeoutMs,
  );
  if (isCancelled()) {
    return 'cancelled';
  }
  client.activate();
  return outcome === 'timeout' ? 'timeout' : 'restarted';
};
