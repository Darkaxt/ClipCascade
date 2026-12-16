const { Client } = jest.requireActual('@stomp/stompjs');
import { createStompTransportConfig } from '../StompTransportConfig';
import { restartStompClient } from '../StompRestart';

const makeClient = sockets =>
  new Client({
    ...createStompTransportConfig({ reconnectDelay: 10000, heartbeatIncoming: 20000 }),
    webSocketFactory: () => {
      // The socket never answers DISCONNECT with a receipt and never closes.
      const socket = { readyState: 1, send: jest.fn(), close: jest.fn() };
      sockets.push(socket);
      return socket;
    },
  });

const connect = socket => {
  socket.onopen();
  socket.onmessage({ data: 'CONNECTED\nversion:1.2\nheart-beat:0,0\n\n\0' });
};

const connectFrame = socket =>
  socket.send.mock.calls.map(([frame]) => String(frame)).find(frame => frame.startsWith('CONNECT'));

describe('restartStompClient', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('restarts a connected client on a silent link and applies the new heartbeat', async () => {
    const sockets = [];
    const client = makeClient(sockets);
    client.activate();
    await Promise.resolve();
    connect(sockets[0]);
    expect(client.connected).toBe(true);

    const outcome = await restartStompClient(client, {
      heartbeatIncoming: 300000,
      reconnectDelay: 300000,
    });
    expect(outcome).toBe('restarted');
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1].onopen();
    expect(connectFrame(sockets[1])).toContain('heart-beat:0,300000');
    await client.deactivate({ force: true });
  });

  test('a pending short retry is replaced by the new backoff', async () => {
    const sockets = [];
    const client = makeClient(sockets);
    client.activate();
    await Promise.resolve();
    sockets[0].onclose({ code: 1006 });
    // A 10 s retry is now scheduled; going idle must not keep it.
    await restartStompClient(client, { reconnectDelay: 300000 });
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1].onclose({ code: 1006 });
    await jest.advanceTimersByTimeAsync(10000);
    expect(sockets).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(290000);
    expect(sockets).toHaveLength(3);
    await client.deactivate({ force: true });
  });

  test('does not reactivate after cancellation', async () => {
    const sockets = [];
    const client = makeClient(sockets);
    client.activate();
    await Promise.resolve();
    connect(sockets[0]);
    const outcome = await restartStompClient(client, { isCancelled: () => true });
    expect(outcome).toBe('cancelled');
    expect(client.active).toBe(false);
    expect(sockets).toHaveLength(1);
  });

  test('a deactivate that never settles is bounded', async () => {
    const client = {
      deactivate: jest.fn(() => new Promise(() => {})),
      activate: jest.fn(),
    };
    const pending = restartStompClient(client, { timeoutMs: 5000 });
    await jest.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toBe('timeout');
    expect(client.activate).toHaveBeenCalledTimes(1);
  });
});
