import {
  createPendingShareQueue,
  PENDING_SHARE_MAX_AGE_MS,
} from '../PendingShareQueue';

const share = (value, receivedAt = Date.now()) => ({
  event: 'SHARED_TEXT',
  key: 'text',
  value,
  receivedAt,
});

const setup = () => {
  const state = { native: [], connected: false };
  const deliver = jest.fn(async () => {});
  const reportNotSent = jest.fn(async () => {});
  const queue = createPendingShareQueue({
    takeNative: async () => state.native.splice(0),
    isConnected: () => state.connected,
    deliver,
    reportNotSent,
    warn: jest.fn(),
  });
  return { state, deliver, reportNotSent, queue };
};

describe('createPendingShareQueue', () => {
  test('shares taken before the connection are sent once, in order, across repeated drains', async () => {
    const { state, deliver, reportNotSent, queue } = setup();
    state.native.push(share('one'), share('two'));
    await queue.start();
    state.native.push(share('three'));
    await queue.take();
    expect(deliver).not.toHaveBeenCalled();

    let finishFirst;
    deliver.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    state.connected = true;
    const first = queue.drain();
    const second = queue.drain();
    await Promise.resolve();
    await Promise.resolve();
    // The second drain joins the first: nothing else is sent meanwhile.
    expect(deliver.mock.calls).toEqual([['text', 'one']]);
    finishFirst();
    await Promise.all([first, second]);
    await queue.drain();
    expect(deliver.mock.calls).toEqual([['text', 'one'], ['text', 'two'], ['text', 'three']]);

    await queue.reportUnsent();
    expect(reportNotSent).not.toHaveBeenCalled();
  });

  test('a held share that expires while disconnected is reported once and never sent', async () => {
    const { state, deliver, reportNotSent, queue } = setup();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      state.native.push(share('late'));
      await queue.start();
      now.mockReturnValue(1000 + PENDING_SHARE_MAX_AGE_MS);
      await queue.drain();
      expect(reportNotSent).not.toHaveBeenCalled();
      now.mockReturnValue(1001 + PENDING_SHARE_MAX_AGE_MS);
      await queue.drain();
      state.connected = true;
      await queue.drain();
      await queue.reportUnsent();
    } finally {
      now.mockRestore();
    }
    expect(reportNotSent.mock.calls).toEqual([['text']]);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('shutdown reports each unsent share once and leaves out the one being sent', async () => {
    const { state, deliver, reportNotSent, queue } = setup();
    let finishFirst;
    deliver.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    state.connected = true;
    state.native.push(share('sending'), share('waiting'), {
      event: 'SHARED_FILES', key: 'files', value: 'content://x/a.txt', receivedAt: Date.now(),
    });
    const started = queue.start();
    while (!finishFirst) {
      await Promise.resolve();
    }
    await queue.reportUnsent();
    await queue.reportUnsent();
    finishFirst();
    await started;
    expect(reportNotSent.mock.calls).toEqual([['text'], ['files']]);
    expect(deliver.mock.calls).toEqual([['text', 'sending']]);
    expect(queue.hasHeld()).toBe(false);
  });
});
