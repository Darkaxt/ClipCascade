let mockNativeEventListeners = {};
let mockNativeModules;
let mockWsIsRunning = true;
let mockEcho = '';

jest.mock('react-native', () => ({
  NativeEventEmitter: jest.fn().mockImplementation(() => ({
    addListener: jest.fn((eventName, callback) => {
      mockNativeEventListeners[eventName] = callback;
      return { remove: jest.fn() };
    }),
  })),
  NativeModules: mockNativeModules,
  DeviceEventEmitter: {
    addListener: jest.fn((eventName, callback) => {
      mockNativeEventListeners[eventName] = callback;
      return { remove: jest.fn() };
    }),
    removeAllListeners: jest.fn(),
  },
  Alert: {
    alert: jest.fn(),
  },
}));

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  AndroidImportance: {
    DEFAULT: 3,
    HIGH: 4,
    LOW: 2,
  },
  default: {
    createChannel: jest.fn(async ({ id }) => id),
    cancelNotification: jest.fn(async () => {}),
    displayNotification: jest.fn(async () => {}),
    getDisplayedNotifications: jest.fn(async () => []),
  },
}));

jest.mock('@stomp/stompjs', () => ({
  Client: jest.fn().mockImplementation(function StompClient(config) {
    this.config = config;
    this.active = false;
    this.connected = false;
    this.publish = jest.fn();
    this.subscribe = jest.fn();
    this.activate = jest.fn(async () => {
      this.active = true;
      this.connected = true;
      await config.onConnect?.();
    });
    this.deactivate = jest.fn(async () => {
      this.active = false;
      this.connected = false;
    });
  }),
}));

jest.mock('react-native-aes-gcm-crypto', () => ({
  encrypt: jest.fn(),
  decrypt: jest.fn(),
}));

jest.mock('react-native-webrtc', () => ({
  RTCPeerConnection: jest.fn(),
  RTCIceCandidate: jest.fn(),
  RTCSessionDescription: jest.fn(),
}));

jest.mock('@react-native-clipboard/clipboard', () => ({
  __esModule: true,
  default: {},
}));

jest.mock('../AsyncStorageManagement', () => ({
  setDataInAsyncStorage: jest.fn(),
  getDataFromAsyncStorage: jest.fn(),
  getMultipleDataFromAsyncStorage: jest.fn(),
  clearAsyncStorage: jest.fn(),
}));

jest.mock('../ClipboardEventLog', () => ({
  appendClipboardEvent: jest.fn(),
  clearClipboardEvents: jest.fn(),
}));

mockNativeModules = {
  NativeBridgeModule: {
    clearInactiveServiceNotification: jest.fn(),
    startSyncService: jest.fn(async () => true),
    stopSyncService: jest.fn(),
    getFlagsSync: jest.fn(),
    copyTextToClipboard: jest.fn(async () => true),
    waitForServiceTick: jest.fn(() => new Promise(resolve => setTimeout(resolve, 1000))),
  },
  ClipboardListener: {
    startListening: jest.fn(async () => 'enabled'),
    stopListening: jest.fn(async () => {}),
  },
  ShizukuClipboard: {
    getStatus: jest.fn(async () => 'disabled'),
    startListening: jest.fn(async () => 'disabled'),
    stopListening: jest.fn(async () => {}),
  },
};

const notifee = require('@notifee/react-native').default;
const { appendClipboardEvent } = require('../ClipboardEventLog');
const {
  getDataFromAsyncStorage,
  getMultipleDataFromAsyncStorage,
  setDataInAsyncStorage,
} = require('../AsyncStorageManagement');
const { Client } = require('@stomp/stompjs');
const { armLocalClipboardReplay } = require('../LocalClipboardReplay');
const StartForegroundService = require('../StartForegroundService');
const runTask = data => StartForegroundService.runSyncServiceTask(data);
const { resendClipboardText } = require('../ClipboardResend');

describe('StartForegroundService notification contract', () => {
  let storage;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    storage = {};
    mockNativeEventListeners = {};
    mockWsIsRunning = true;
    mockEcho = '';
    mockNativeModules.NativeBridgeModule.getFlagsSync.mockImplementation(() =>
      JSON.stringify({
        wsIsRunning: mockWsIsRunning ? 'true' : 'false',
        echo: mockEcho,
        downloadFiles: 'false',
        filesAvailableToDownload: 'false',
        enable_image_sharing: 'true',
        enable_file_sharing: 'true',
        enable_shizuku_clipboard_backend: 'false',
        enable_websocket_status_notification: 'false',
        max_clipboard_size_local_limit_bytes: '1048576',
      }),
    );
    getMultipleDataFromAsyncStorage.mockResolvedValue({
      websocket_url: 'wss://clipcascade.example/clip',
      cipher_enabled: 'false',
      maxsize: '1048576',
      server_mode: 'P2S',
      stun_url: '',
      enable_image_sharing: 'true',
      enable_file_sharing: 'true',
      enable_shizuku_clipboard_backend: 'false',
      enable_websocket_status_notification: 'false',
      max_clipboard_size_local_limit_bytes: '1048576',
      api_key: 'cck_test',
    });
    getDataFromAsyncStorage.mockImplementation(async key => storage[key] || '');
    setDataInAsyncStorage.mockImplementation(async (key, value) => {
      storage[key] = value;
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('starts the native sync service with its launch reason', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    expect(await StartForegroundService({ launchReason: 'BOOT_COMPLETED' })).toEqual([
      true,
      'Foreground service is running',
    ]);
    expect(bridge.startSyncService).toHaveBeenLastCalledWith('BOOT_COMPLETED');
    await StartForegroundService();
    expect(bridge.startSyncService).toHaveBeenLastCalledWith('USER_START');
    bridge.startSyncService.mockResolvedValueOnce(false);
    expect((await StartForegroundService())[0]).toBe(false);
    // The native service owns the foreground notification.
    expect(notifee.displayNotification).not.toHaveBeenCalled();
  });

  test('does not publish a Shizuku outage notification during boot startup grace', async () => {
    getMultipleDataFromAsyncStorage.mockResolvedValue({
      websocket_url: 'wss://clipcascade.example/clip',
      cipher_enabled: 'false',
      maxsize: '1048576',
      server_mode: 'P2S',
      stun_url: '',
      enable_image_sharing: 'true',
      enable_file_sharing: 'true',
      enable_shizuku_clipboard_backend: 'true',
      enable_websocket_status_notification: 'false',
      max_clipboard_size_local_limit_bytes: '1048576',
      api_key: 'cck_test',
    });
    mockNativeModules.NativeBridgeModule.getFlagsSync.mockImplementation(() =>
      JSON.stringify({
        wsIsRunning: mockWsIsRunning ? 'true' : 'false',
        echo: '',
        downloadFiles: 'false',
        filesAvailableToDownload: 'false',
        enable_image_sharing: 'true',
        enable_file_sharing: 'true',
        enable_shizuku_clipboard_backend: 'true',
        enable_websocket_status_notification: 'false',
        max_clipboard_size_local_limit_bytes: '1048576',
      }),
    );
    mockNativeModules.ShizukuClipboard.getStatus.mockResolvedValue({
      status: 'disconnected',
    });

    const foregroundRun = runTask({ launchReason: 'BOOT_COMPLETED' });

    for (
      let attempts = 0;
      attempts < 20 && storage.shizuku_status !== 'startup_pending';
      attempts += 1
    ) {
      await Promise.resolve();
    }

    const shizukuStatusDuringBoot = storage.shizuku_status;
    const postedUnavailableNotification =
      notifee.displayNotification.mock.calls.some(
        ([notification]) =>
          notification.title ===
          'ClipCascade: Shizuku clipboard backend unavailable',
      );

    mockWsIsRunning = false;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await foregroundRun;

    expect(shizukuStatusDuringBoot).toBe('startup_pending');
    expect(postedUnavailableNotification).toBe(false);
    expect(notifee.displayNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'ClipCascade: Shizuku clipboard backend unavailable',
      }),
    );
  });

  test.each([
    [['disconnected']],
    // The binder dies and comes back while the start is in flight: the
    // later "connected" must not hide the stop that ended the poller.
    [['disconnected', 'connected']],
  ])('Shizuku events %j while capture is starting pause capture', async events => {
    getMultipleDataFromAsyncStorage.mockResolvedValue({
      websocket_url: 'wss://clipcascade.example/clip',
      cipher_enabled: 'false',
      maxsize: '1048576',
      server_mode: 'P2S',
      stun_url: '',
      enable_image_sharing: 'true',
      enable_file_sharing: 'true',
      enable_shizuku_clipboard_backend: 'true',
      enable_websocket_status_notification: 'false',
      max_clipboard_size_local_limit_bytes: '1048576',
      api_key: 'cck_test',
    });
    mockNativeModules.NativeBridgeModule.getFlagsSync.mockImplementation(() =>
      JSON.stringify({
        wsIsRunning: mockWsIsRunning ? 'true' : 'false',
        echo: '',
        downloadFiles: 'false',
        filesAvailableToDownload: 'false',
        enable_image_sharing: 'true',
        enable_file_sharing: 'true',
        enable_shizuku_clipboard_backend: 'true',
        enable_websocket_status_notification: 'false',
        max_clipboard_size_local_limit_bytes: '1048576',
      }),
    );
    const shizuku = mockNativeModules.ShizukuClipboard;
    shizuku.getStatus.mockResolvedValue({ status: 'connected' });
    shizuku.startListening.mockImplementationOnce(async () => {
      // The native poller fails before startListening resolves.
      for (const status of events) {
        await mockNativeEventListeners.onShizukuStatusChange?.({ status });
      }
      return { status: 'connected', started: true };
    });

    const foregroundRun = runTask({ launchReason: 'USER_START' });
    for (
      let attempts = 0;
      attempts < 50 && storage.shizuku_status !== 'disconnected';
      attempts += 1
    ) {
      await Promise.resolve();
    }
    const statusAfterStart = storage.shizuku_status;

    mockWsIsRunning = false;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await foregroundRun;
    shizuku.getStatus.mockResolvedValue('disabled');

    expect(statusAfterStart).toBe('disconnected');
  });

  test('does not require server self-echo before sending another P2S clipboard item', async () => {
    const foregroundRun = runTask({
      id: 'ClipCascade_Foreground_Service_Notification_Id',
    });

    for (
      let attempts = 0;
      attempts < 20 &&
      (!Client.mock.instances[0]?.activate ||
        !mockNativeEventListeners.onClipboardChange);
      attempts += 1
    ) {
      await Promise.resolve();
    }

    const stompInstance = Client.mock.instances[0];
    await stompInstance.activate.mock.results[0].value;

    expect(stompInstance.config.discardWebsocketOnCommFailure).toBe(true);

    expect(mockNativeEventListeners.onClipboardChange).toEqual(
      expect.any(Function),
    );

    await mockNativeEventListeners.onClipboardChange({
      type: 'text',
      content: 'first local clipboard',
      backend: 'legacy',
    });
    await mockNativeEventListeners.onClipboardChange({
      type: 'text',
      content: 'second local clipboard',
      backend: 'legacy',
    });

    const clipboardSends = () => stompInstance.publish.mock.calls.filter(
      ([message]) => message.destination === '/app/cliptext',
    );
    expect(clipboardSends()).toHaveLength(2);
    const healthMessages = () => stompInstance.publish.mock.calls.filter(
      ([message]) => message.destination === '/app/client-health',
    ).map(([message]) => JSON.parse(message.body));
    expect(healthMessages()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'hello', platform: 'android' }),
      { protocol: 1, kind: 'ack', ackType: 'clipboard_detected', clipboardType: 'text' },
    ]));
    const healthCallback = stompInstance.subscribe.mock.calls.find(
      ([destination]) => destination === '/user/queue/client-health',
    )[1];
    const eventsBeforeProbe = appendClipboardEvent.mock.calls.length;
    await healthCallback({ body: JSON.stringify({ protocol: 1, kind: 'probe', probeId: 'probe-test' }) });
    expect(healthMessages()).toContainEqual({ protocol: 1, kind: 'ack', ackType: 'client_alive', probeId: 'probe-test' });
    expect(appendClipboardEvent.mock.calls).toHaveLength(eventsBeforeProbe);
    expect(clipboardSends()).toHaveLength(2);
    // Explicit resend bypasses both immediate duplicates and inbound echo guards.
    expect(await resendClipboardText('row', () => 'second local clipboard')).toBe('sent');
    expect(await resendClipboardText('row', () => 'second local clipboard')).toBe('sent');
    expect(clipboardSends()).toHaveLength(4);
    await mockNativeEventListeners.onClipboardChange({
      type: 'text', content: 'second local clipboard', backend: 'legacy',
    });
    expect(clipboardSends()).toHaveLength(5);
    const deliveryCallback = stompInstance.subscribe.mock.calls.find(
      ([destination]) => destination === '/user/queue/clipboard-delivery',
    )[1];
    const deliveryId = JSON.parse(clipboardSends()[4][0].body).metadata.deliveryId;
    await deliveryCallback({ body: JSON.stringify({ protocol: 1, kind: 'clipboard_delivery',
      deliveryId, expected: 1, applied: 1, complete: true }) });
    await mockNativeEventListeners.onClipboardChange({
      type: 'text', content: 'second local clipboard', backend: 'legacy',
    });
    expect(clipboardSends()).toHaveLength(5);
    expect(await resendClipboardText('row', () => 'x'.repeat(1048577))).toBe('failed');
    expect(clipboardSends()).toHaveLength(5);
    stompInstance.connected = false;
    expect(await resendClipboardText('row', () => 'second local clipboard')).toBe('disconnected');
    expect(clipboardSends()).toHaveLength(5);
    stompInstance.connected = true;
    expect(appendClipboardEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'outbound',
        status: 'Sent',
        content: 'first local clipboard',
      }),
    );
    expect(appendClipboardEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'outbound',
        status: 'Sent',
        content: 'second local clipboard',
      }),
    );

    const receive = stompInstance.subscribe.mock.calls.find(
      ([destination]) => destination === '/user/queue/cliptext',
    )[1];
    const acknowledgements = () => stompInstance.publish.mock.calls.filter(
      ([message]) => message.destination === '/app/clipboard-ack',
    );
    const inbound = { body: JSON.stringify({ type: 'text', payload: 'remote test',
      metadata: { deliveryId: 'test-application-id', sourceSessionId: 'windows-session' } }) };
    mockNativeModules.NativeBridgeModule.copyTextToClipboard.mockRejectedValueOnce(new Error('native write failed'));
    await receive(inbound);
    expect(acknowledgements()).toHaveLength(0);
    await receive(inbound);
    expect(acknowledgements()).toHaveLength(1);
    await receive(inbound);
    expect(acknowledgements()).toHaveLength(2);
    expect(mockNativeModules.NativeBridgeModule.copyTextToClipboard).toHaveBeenCalledTimes(2);
    expect(JSON.parse(acknowledgements()[0][0].body)).toEqual({
      protocol: 1, ackType: 'clipboard_applied', deliveryId: 'test-application-id', sourceSessionId: 'windows-session',
    });
    await receive({ body: JSON.stringify({ type: 'files', payload: '{}',
      metadata: { deliveryId: 'files-not-applied', sourceSessionId: 'windows-session' } }) });
    expect(acknowledgements()).toHaveLength(2);

    mockWsIsRunning = false;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await foregroundRun;
  });

  test('deactivates the previous STOMP client before a replacement run connects', async () => {
    const firstRun = runTask({ id: 'first' });

    for (
      let attempts = 0;
      attempts < 20 && !Client.mock.instances[0]?.activate;
      attempts += 1
    ) {
      await Promise.resolve();
    }

    const firstClient = Client.mock.instances[0];
    await firstClient.activate.mock.results[0].value;
    const replacementRun = runTask({ id: 'replacement' });

    jest.advanceTimersByTime(1000);
    await firstRun;
    for (
      let attempts = 0;
      attempts < 20 && !Client.mock.instances[1]?.activate;
      attempts += 1
    ) {
      await Promise.resolve();
    }

    const replacementClient = Client.mock.instances[1];
    mockWsIsRunning = false;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await replacementRun;

    expect(firstClient.deactivate).toHaveBeenCalledTimes(1);
    expect(firstClient.deactivate).toHaveBeenCalledWith({ force: true });
    expect(replacementClient.activate).toHaveBeenCalledTimes(1);
    expect(firstClient.deactivate.mock.invocationCallOrder[0]).toBeLessThan(
      replacementClient.activate.mock.invocationCallOrder[0],
    );
  });

  test('discards stalled STOMP recovery and continues answering watchdog pings', async () => {
    const foregroundRun = runTask({ id: 'recovery' });
    for (
      let attempts = 0;
      attempts < 20 && !Client.mock.instances[0]?.activate;
      attempts += 1
    ) {
      await Promise.resolve();
    }
    const client = Client.mock.instances[0];
    await client.activate.mock.results[0].value;
    client.connected = false;
    await client.config.onWebSocketClose({ code: 1006 });
    client.deactivate.mockImplementation(async options => {
      if (!options?.force) {
        // A broken native socket never supplies the close event.
        await new Promise(() => {});
      }
      client.active = false;
      client.connected = false;
    });
    mockEcho = 'ping';
    jest.setSystemTime(Date.now() + 60000);
    await jest.advanceTimersByTimeAsync(1000);
    const pongAfterRecovery = storage.echo;
    mockWsIsRunning = false;
    await jest.advanceTimersByTimeAsync(1000);
    await foregroundRun;

    expect(client.deactivate).toHaveBeenCalledWith({ force: true });
    expect(client.activate).toHaveBeenCalledTimes(2);
    expect(pongAfterRecovery).toBe('pong');
    expect(
      mockNativeModules.NativeBridgeModule.clearInactiveServiceNotification,
    ).toHaveBeenCalled();
  });

  test('does not send text restored from activity history', async () => {
    const foregroundRun = runTask({
      id: 'ClipCascade_Foreground_Service_Notification_Id',
    });

    for (
      let attempts = 0;
      attempts < 20 &&
      (!Client.mock.instances[0]?.activate ||
        !mockNativeEventListeners.onClipboardChange);
      attempts += 1
    ) {
      await Promise.resolve();
    }

    const stompInstance = Client.mock.instances[0];
    await stompInstance.activate.mock.results[0].value;
    await armLocalClipboardReplay({
      setValue: setDataInAsyncStorage,
      content: 'history-only text',
    });

    await mockNativeEventListeners.onClipboardChange({
      type: 'text',
      content: 'history-only text',
      backend: 'legacy',
    });

    expect(stompInstance.publish.mock.calls.filter(
      ([message]) => message.destination === '/app/cliptext',
    )).toHaveLength(0);
    expect(appendClipboardEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'outbound',
        content: 'history-only text',
      }),
    );
    mockWsIsRunning = false;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await foregroundRun;
  });

  const startConnectedRun = async data => {
    const run = runTask(data);
    for (
      let attempts = 0;
      attempts < 20 && !Client.mock.instances[0]?.activate;
      attempts += 1
    ) {
      await Promise.resolve();
    }
    const client = Client.mock.instances[0];
    await client.activate.mock.results[0].value;
    return { run, client };
  };

  test('screen-off and wake restarts never wait for a broker receipt', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    let interactive = false;
    bridge.isInteractive = jest.fn(() => interactive);
    const { run, client } = await startConnectedRun({ id: 'idle' });
    client.deactivate.mockImplementation(async options => {
      if (!options?.force) {
        // A silently dead link never answers DISCONNECT or closes.
        await new Promise(() => {});
      }
      client.active = false;
      client.connected = false;
    });

    // First tick records when the screen went off.
    await jest.advanceTimersByTimeAsync(1000);
    expect(client.heartbeatIncoming).toBeUndefined();
    jest.setSystemTime(Date.now() + 61000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(client.heartbeatIncoming).toBe(300000);
    expect(client.reconnectDelay).toBe(300000);
    mockEcho = 'ping';
    await jest.advanceTimersByTimeAsync(1000);
    expect(storage.echo).toBe('pong');

    interactive = true;
    await jest.advanceTimersByTimeAsync(1000);
    expect(client.heartbeatIncoming).toBe(20000);
    expect(client.reconnectDelay).toBe(10000);
    expect(client.deactivate).not.toHaveBeenCalledWith();
    expect(client.deactivate.mock.calls.every(([options]) => options?.force === true)).toBe(true);
    expect(client.activate).toHaveBeenCalledTimes(3);

    mockWsIsRunning = false;
    await jest.advanceTimersByTimeAsync(1000);
    await run;
    delete bridge.isInteractive;
  });

  test('a runtime failure keeps sync enabled and releases the transport', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    storage.wsIsRunning = 'true';
    const { run, client } = await startConnectedRun({ id: 'failure' });
    bridge.waitForServiceTick.mockImplementationOnce(() =>
      Promise.reject(new Error('tick failed')),
    );
    await jest.advanceTimersByTimeAsync(1000);
    await jest.advanceTimersByTimeAsync(1000);
    await run;

    expect(storage.wsIsRunning).toBe('true');
    expect(storage.wsStatusMessage).toContain('restarting');
    expect(client.deactivate).toHaveBeenCalledWith({ force: true });
    expect(bridge.stopSyncService).not.toHaveBeenCalled();
  });

  test('Stop stops the native service', async () => {
    const { run } = await startConnectedRun({ id: 'stop' });
    mockWsIsRunning = false;
    await jest.advanceTimersByTimeAsync(1000);
    await run;
    expect(mockNativeModules.NativeBridgeModule.stopSyncService).toHaveBeenCalled();
    expect(storage.wsForegroundServiceTerminated).toBe('true');
  });
});
