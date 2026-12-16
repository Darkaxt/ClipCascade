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
  default: { setString: jest.fn() },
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
  updateClipboardEventStatus: jest.fn(),
}));

mockNativeModules = {
  NativeBridgeModule: {
    clearInactiveServiceNotification: jest.fn(),
    startSyncService: jest.fn(async () => true),
    stopSyncService: jest.fn(),
    getFlagsSync: jest.fn(),
    copyTextToClipboard: jest.fn(async () => true),
    copyBase64ImageToClipboardUsingCache: jest.fn(async () => 'ok'),
    takePendingShares: jest.fn(async () => []),
    getFileSize: jest.fn(async () => 3),
    getFileName: jest.fn(async path => path.split('/').pop()),
    getFileAsBase64: jest.fn(async () => 'aGk='),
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
const {
  appendClipboardEvent,
  updateClipboardEventStatus,
} = require('../ClipboardEventLog');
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
  const flush = async (rounds = 30) => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  };
  const waitFor = async condition => {
    for (let i = 0; i < 2000 && !condition(); i += 1) {
      await Promise.resolve();
    }
    expect(condition()).toBe(true);
  };
  const startCapturingRun = async data => {
    const started = await startConnectedRun(data);
    await waitFor(() => Boolean(mockNativeEventListeners.onClipboardChange));
    return started;
  };
  const stopRun = async run => {
    mockWsIsRunning = false;
    await jest.advanceTimersByTimeAsync(1000);
    await run;
  };
  const clipSends = client => client.publish.mock.calls
    .filter(([message]) => message.destination === '/app/cliptext')
    .map(([message]) => JSON.parse(message.body));
  const subscription = (client, destination) =>
    client.subscribe.mock.calls.find(([d]) => d === destination)[1];
  const statuses = () => appendClipboardEvent.mock.calls.map(([event]) => event);

  test('a share queued before the runner was ready is sent once; a stale one is reported', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    const { DeviceEventEmitter } = require('react-native');
    bridge.takePendingShares.mockResolvedValueOnce([
      { event: 'SHARED_TEXT', key: 'text', value: 'cold share', receivedAt: Date.now() },
    ]);
    const { run, client } = await startConnectedRun({ id: 'share' });
    await waitFor(() => clipSends(client).length === 1);
    expect(bridge.takePendingShares).toHaveBeenCalledTimes(1);
    expect(clipSends(client).map(m => m.payload)).toEqual(['cold share']);
    expect(DeviceEventEmitter.addListener).toHaveBeenCalledWith('SHARED_PENDING', expect.any(Function));

    // A share that waited longer than 120 s is not sent; the user is told.
    bridge.takePendingShares.mockResolvedValueOnce([
      { event: 'SHARED_TEXT', key: 'text', value: 'too old', receivedAt: Date.now() - 121000 },
    ]);
    await mockNativeEventListeners.SHARED_PENDING();
    await waitFor(() => notifee.displayNotification.mock.calls.length > 0);
    expect(clipSends(client).map(m => m.payload)).toEqual(['cold share']);
    expect(notifee.displayNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Share not sent: ClipCascade was not ready',
    }));

    // Sharing the same content again on purpose sends it again.
    for (let i = 0; i < 2; i++) {
      bridge.takePendingShares.mockResolvedValueOnce([
        { event: 'SHARED_TEXT', key: 'text', value: 'again', receivedAt: Date.now() },
      ]);
      await mockNativeEventListeners.SHARED_PENDING();
      await waitFor(() => clipSends(client).length === 2 + i);
    }
    expect(DeviceEventEmitter.addListener).not.toHaveBeenCalledWith('SHARED_TEXT', expect.any(Function));
    expect(clipSends(client).map(m => m.payload)).toEqual(['cold share', 'again', 'again']);
    await stopRun(run);
  });

  test('a queued share waits for the connection instead of failing', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    bridge.takePendingShares.mockResolvedValueOnce([
      { event: 'SHARED_FILES', key: 'files', value: 'content://x/a.txt', receivedAt: Date.now() },
    ]);
    // The broker connection comes up only later.
    Client.mockImplementationOnce(function StompClient(config) {
      this.config = config;
      this.connected = false;
      this.publish = jest.fn();
      this.subscribe = jest.fn();
      this.activate = jest.fn();
      this.deactivate = jest.fn(async () => { this.connected = false; });
    });
    const run = runTask({ id: 'late-connect' });
    await waitFor(() => bridge.takePendingShares.mock.calls.length === 1);
    await flush(200);
    const client = Client.mock.instances[0];
    expect(clipSends(client)).toHaveLength(0);
    expect(statuses().some(e => e.status === 'Error')).toBe(false);
    client.connected = true;
    await client.config.onConnect();
    await waitFor(() => clipSends(client).length === 1);
    expect(clipSends(client).map(m => m.type)).toEqual(['files']);
    await stopRun(run);
  });

  test('a share taken but not sent when the run ends is reported, not dropped', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    bridge.takePendingShares.mockResolvedValueOnce([
      { event: 'SHARED_TEXT', key: 'text', value: 'unsent', receivedAt: Date.now() },
    ]);
    Client.mockImplementationOnce(function StompClient(config) {
      this.config = config;
      this.connected = false;
      this.publish = jest.fn();
      this.subscribe = jest.fn();
      this.activate = jest.fn();
      this.deactivate = jest.fn(async () => { this.connected = false; });
    });
    const run = runTask({ id: 'unsent-share' });
    await waitFor(() => bridge.takePendingShares.mock.calls.length === 1);
    await flush(200);
    expect(notifee.displayNotification).not.toHaveBeenCalledWith(expect.objectContaining({
      title: 'Share not sent: ClipCascade was not ready',
    }));
    await stopRun(run);
    expect(notifee.displayNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Share not sent: ClipCascade was not ready',
    }));
    expect(statuses().some(e => e.status === 'Error'
      && e.metadata?.statusDetail === 'Share not sent: ClipCascade was not ready')).toBe(true);
  });

  test('inbound writes do not suppress new external copies; own image cache URI is an echo', async () => {
    const { run, client } = await startCapturingRun({ id: 'echo' });
    const receive = subscription(client, '/user/queue/cliptext');
    await receive({ body: JSON.stringify({ type: 'text', payload: 'remote text' }) });
    await receive({ body: JSON.stringify({ type: 'image', payload: 'aGk=' }) });
    expect(mockNativeModules.NativeBridgeModule.copyBase64ImageToClipboardUsingCache).toHaveBeenCalled();

    // A fresh external copy of the same text right after the inbound write.
    await mockNativeEventListeners.onClipboardChange({ type: 'text', content: 'remote text', backend: 'legacy' });
    // An unrelated screenshot right after the inbound image.
    await mockNativeEventListeners.onClipboardChange({
      type: 'image', content: 'content://media/external/images/media/7', backend: 'legacy' });
    // A delayed echo of the image this app wrote.
    jest.setSystemTime(Date.now() + 60000);
    await mockNativeEventListeners.onClipboardChange({
      type: 'image',
      content: 'content://com.darkaxt.clipcascade.fileprovider/my_cache/clipboard_image_1.png',
      backend: 'legacy' });
    expect(clipSends(client).map(m => m.type)).toEqual(['text', 'image']);
    await stopRun(run);
  });

  test('a retried completed delivery is re-acknowledged without touching newer files or activity', async () => {
    const bridge = mockNativeModules.NativeBridgeModule;
    const { run, client } = await startCapturingRun({ id: 'retry' });
    const receive = subscription(client, '/user/queue/cliptext');
    const acks = () => client.publish.mock.calls.filter(([m]) => m.destination === '/app/clipboard-ack');
    const text = { body: JSON.stringify({ type: 'text', payload: 'applied once',
      metadata: { deliveryId: 'text-1', sourceSessionId: 'windows' } }) };
    await receive(text);
    expect(acks()).toHaveLength(1);
    await receive({ body: JSON.stringify({ type: 'files', payload: JSON.stringify({ 'a.txt': 'aGk=' }),
      metadata: { deliveryId: 'files-1', sourceSessionId: 'windows' } }) });
    expect(storage.filesAvailableToDownload).toBe('true');
    const eventsBefore = appendClipboardEvent.mock.calls.length;
    const cancelsBefore = notifee.cancelNotification.mock.calls.length;

    await receive(text);
    expect(acks()).toHaveLength(2);
    expect(bridge.copyTextToClipboard).toHaveBeenCalledTimes(1);
    expect(storage.filesAvailableToDownload).toBe('true');
    expect(notifee.cancelNotification.mock.calls.length).toBe(cancelsBefore);
    expect(appendClipboardEvent.mock.calls.length).toBe(eventsBefore);
    await stopRun(run);
  });

  test('Delivered updates the Sent row by delivery ID', async () => {
    const { run, client } = await startCapturingRun({ id: 'delivered' });
    await mockNativeEventListeners.onClipboardChange({ type: 'text', content: 'to deliver', backend: 'legacy' });
    const { deliveryId } = clipSends(client)[0].metadata;
    expect(appendClipboardEvent).toHaveBeenCalledWith(expect.objectContaining({
      status: 'Sent', content: 'to deliver', operationKey: `outbound:delivery:${deliveryId}` }));
    await subscription(client, '/user/queue/clipboard-delivery')({ body: JSON.stringify({
      protocol: 1, kind: 'clipboard_delivery', deliveryId, expected: 1, applied: 1, complete: true }) });
    expect(updateClipboardEventStatus).toHaveBeenCalledWith(`outbound:delivery:${deliveryId}`,
      expect.objectContaining({ status: 'Delivered' }));
    expect(statuses().some(e => e.status === 'Delivered')).toBe(false);
    await stopRun(run);
  });

  test('two selected files with the same basename are both sent', async () => {
    const { run, client } = await startCapturingRun({ id: 'files' });
    await mockNativeEventListeners.onClipboardChange({
      type: 'files', content: 'content://a/report.pdf,content://b/report.pdf', backend: 'legacy' });
    expect(Object.keys(JSON.parse(clipSends(client)[0].payload))).toEqual(['report.pdf', 'report (1).pdf']);
    await stopRun(run);
  });

  describe('P2P', () => {
    let sockets;
    const originalWebSocket = Object.getOwnPropertyDescriptor(global, 'WebSocket');
    const { RTCPeerConnection } = require('react-native-webrtc');

    beforeEach(() => {
      sockets = [];
      const MockSocket = jest.fn(function MockSocket() {
        this.readyState = 1;
        this.send = jest.fn();
        this.close = jest.fn();
        sockets.push(this);
      });
      MockSocket.OPEN = 1;
      // Node's own WebSocket is an accessor: plain assignment is ignored.
      Object.defineProperty(global, 'WebSocket', {
        value: MockSocket, writable: true, configurable: true,
      });
      getMultipleDataFromAsyncStorage.mockResolvedValue({
        websocket_url: 'wss://clipcascade.example/p2p', cipher_enabled: 'false', maxsize: '1048576',
        server_mode: 'P2P', stun_url: 'stun:example', enable_image_sharing: 'true',
        enable_file_sharing: 'true', enable_shizuku_clipboard_backend: 'false',
        enable_websocket_status_notification: 'false',
        max_clipboard_size_local_limit_bytes: '1048576', api_key: '',
      });
      storage.wsIsRunning = 'true';
    });
    afterEach(() => {
      if (originalWebSocket) {
        Object.defineProperty(global, 'WebSocket', originalWebSocket);
      } else {
        delete global.WebSocket;
      }
    });

    const advanceUntil = async condition => {
      for (let i = 0; i < 200 && !condition(); i += 1) {
        await flush(50);
        jest.advanceTimersByTime(50);
      }
      expect(condition()).toBe(true);
    };

    const startP2P = async (id, count = 1) => {
      const run = runTask({ id });
      await advanceUntil(() => sockets.length === count && Boolean(mockNativeEventListeners.onClipboardChange));
      // Wrapped: returning the run promise itself would wait for the run.
      return { run };
    };

    test('Stop during the reconnect backoff opens no new signaling socket', async () => {
      const { run } = await startP2P('p2p-stop');
      expect(sockets).toHaveLength(1);
      await sockets[0].onclose({ reason: 'lost' });
      await stopRun(run);
      // The intent flag comes back (a quick Start) before the timer fires.
      storage.wsIsRunning = 'true';
      await jest.advanceTimersByTimeAsync(15000);
      expect(sockets).toHaveLength(1);
    });

    test('a late close from a replaced run does not open a second signaling run', async () => {
      const { run: first } = await startP2P('p2p-first');
      const lateClose = sockets[0].onclose;
      mockNativeEventListeners = {};
      const second = runTask({ id: 'p2p-second' });
      await jest.advanceTimersByTimeAsync(1000);
      await first;
      await advanceUntil(() => sockets.length === 2 && Boolean(mockNativeEventListeners.onClipboardChange));
      await lateClose({ reason: 'late' });
      await jest.advanceTimersByTimeAsync(15000);
      expect(sockets).toHaveLength(2);
      await stopRun(second);
    });

    test('sends multibyte fragments to accepting peers only and records file offers as Available', async () => {
      const channel = { readyState: 'open', send: jest.fn(), close: jest.fn() };
      RTCPeerConnection.mockImplementation(function MockPc() {
        this.createDataChannel = jest.fn(async () => channel);
        this.createOffer = jest.fn(async () => ({}));
        this.setLocalDescription = jest.fn(async () => {});
        this.close = jest.fn();
        this.localDescription = {};
      });
      const { run } = await startP2P('p2p-send');

      // No peer yet: nothing was delivered, so it is not Sent.
      await mockNativeEventListeners.onClipboardChange({ type: 'text', content: 'nobody', backend: 'legacy' });
      expect(statuses()).toContainEqual(expect.objectContaining({ status: 'Error', content: 'nobody',
        metadata: expect.objectContaining({ statusDetail: 'No recipient available' }) }));
      expect(statuses().some(e => e.status === 'Sent')).toBe(false);

      await sockets[0].onmessage({ data: JSON.stringify({ type: 'ASSIGNED_ID', peerId: 'a' }) });
      await sockets[0].onmessage({ data: JSON.stringify({ type: 'PEER_LIST', peers: ['a', 'b'] }) });
      await waitFor(() => typeof channel.onmessage === 'function');

      const text = 'é'.repeat(7680) + '😀'.repeat(5000);
      await mockNativeEventListeners.onClipboardChange({ type: 'text', content: text, backend: 'legacy' });
      const sent = channel.send.mock.calls.map(([json]) => JSON.parse(json)).filter(m => m.payload !== undefined);
      expect(sent.length).toBeGreaterThan(1);
      expect(sent.every(m => !m.payload.includes('�'))).toBe(true);
      expect(sent.map(m => m.payload).join('')).toBe(text);
      expect(statuses()).toContainEqual(expect.objectContaining({ status: 'Sent',
        metadata: expect.objectContaining({ statusDetail: `${sent.length} fragment(s), 1 peer(s)` }) }));

      // The only channel rejects the send: not Sent.
      channel.send.mockImplementation(() => { throw new Error('closed'); });
      appendClipboardEvent.mockClear();
      await mockNativeEventListeners.onClipboardChange({ type: 'text', content: 'rejected', backend: 'legacy' });
      expect(statuses().some(e => e.status === 'Sent')).toBe(false);
      expect(statuses()).toContainEqual(expect.objectContaining({ status: 'Error', content: 'rejected' }));

      appendClipboardEvent.mockClear();
      await channel.onmessage({ data: JSON.stringify({ type: 'files',
        payload: JSON.stringify({ 'a.txt': 'aGk=' }), metadata: null }) });
      expect(statuses().map(e => e.status)).toEqual(['Received', 'Available']);
      expect(storage.filesAvailableToDownload).toBe('true');
      channel.send.mockReset();
      await stopRun(run);
      RTCPeerConnection.mockReset();
    });
  });
});
