import {
  appendClipboardEvent,
  clearClipboardEvents,
  CLIPBOARD_EVENT_LOG_LIMIT,
  CLIPBOARD_REPLAY_CACHE_LIMIT_BYTES,
  getClipboardEvents,
  getReplayableText,
} from '../ClipboardEventLog';

describe('clipboard activity event log', () => {
  beforeEach(() => {
    clearClipboardEvents();
  });

  test('keeps only the newest 50 events in newest-first order', () => {
    for (let i = 0; i < CLIPBOARD_EVENT_LOG_LIMIT + 5; i++) {
      appendClipboardEvent({
        direction: 'outbound',
        type: 'text',
        status: 'Detected',
        content: `item ${i}`,
      });
    }

    const events = getClipboardEvents();

    expect(events).toHaveLength(CLIPBOARD_EVENT_LOG_LIMIT);
    expect(events[0].preview).toBe('item 54');
    expect(events[CLIPBOARD_EVENT_LOG_LIMIT - 1].preview).toBe('item 5');
  });

  test('stores only truncated normalized previews for text content', () => {
    const content =
      'secret-token-start      copied text with too many characters and unique-sensitive-tail';
    const event = appendClipboardEvent({
      direction: 'outbound',
      type: 'text',
      status: 'Sent',
      content,
    });

    expect(event.preview).toBe(
      'secret-token-start copied text with too many cha...',
    );
    expect(event.replayable).toBe(true);
    expect(getReplayableText(event.id)).toBe(content);
    expect(event).not.toHaveProperty('content');
    expect(JSON.stringify(event)).not.toContain('unique-sensitive-tail');
  });

  test('clearing activity removes private replay text', () => {
    const event = appendClipboardEvent({
      direction: 'inbound',
      type: 'text',
      status: 'Applied',
      content: 'temporary replay value',
    });

    clearClipboardEvents();

    expect(getReplayableText(event.id)).toBeUndefined();
  });

  test('evicts oldest replay text when the byte budget is exceeded', () => {
    const payloadSize = Math.floor(CLIPBOARD_REPLAY_CACHE_LIMIT_BYTES / 2) + 1;
    const oldest = appendClipboardEvent({
      type: 'text',
      content: 'a'.repeat(payloadSize),
    });
    const newest = appendClipboardEvent({
      type: 'text',
      content: 'b'.repeat(payloadSize),
    });

    expect(getReplayableText(oldest.id)).toBeUndefined();
    expect(getReplayableText(newest.id)).toHaveLength(payloadSize);
    expect(getClipboardEvents().find(event => event.id === oldest.id)).toEqual(
      expect.objectContaining({ replayable: false }),
    );
  });

  test('stores image and file metadata without raw payloads', () => {
    const image = appendClipboardEvent({
      direction: 'inbound',
      type: 'image',
      status: 'Applied',
      content: 'raw-image-payload-that-should-not-be-kept',
      metadata: { sizeBytes: 1536 },
    });
    const files = appendClipboardEvent({
      direction: 'outbound',
      type: 'files',
      status: 'Sent',
      content: 'raw-files-payload-that-should-not-be-kept',
      metadata: { fileNames: ['a.txt', 'b.png'] },
    });

    expect(image.preview).toBe('Image');
    expect(image.metadataText).toBe('1.5 KiB');
    expect(files.preview).toBe('2 files: a.txt, b.png');
    expect(image.replayable).toBe(false);
    expect(files.replayable).toBe(false);
    expect(getReplayableText(image.id)).toBeUndefined();
    expect(JSON.stringify(getClipboardEvents())).not.toContain(
      'raw-image-payload-that-should-not-be-kept',
    );
    expect(JSON.stringify(getClipboardEvents())).not.toContain(
      'raw-files-payload-that-should-not-be-kept',
    );
  });

  test('coalesces lifecycle updates for the same clipboard operation', () => {
    appendClipboardEvent({
      direction: 'inbound',
      type: 'text',
      status: 'Received',
      content: 'single copied value',
      operationKey: 'inbound:text:abc123',
    });

    const updated = appendClipboardEvent({
      direction: 'inbound',
      type: 'text',
      status: 'Applied',
      content: 'single copied value',
      operationKey: 'inbound:text:abc123',
    });

    const events = getClipboardEvents();

    expect(events).toHaveLength(1);
    expect(events[0].status).toBe('Applied');
    expect(events[0].preview).toBe('single copied value');
    expect(updated).not.toHaveProperty('operationKey');
    expect(JSON.stringify(events)).not.toContain('abc123');
  });
});

describe('delivery status updates', () => {
  const { updateClipboardEventStatus } = require('../ClipboardEventLog');

  beforeEach(() => {
    clearClipboardEvents();
  });

  test('Delivered updates the Sent row and keeps its replay payload', () => {
    const sent = appendClipboardEvent({
      direction: 'outbound', type: 'text', status: 'Sent', content: 'shared text',
      metadata: { statusDetail: 'Awaiting clipboard application ACK' },
      operationKey: 'outbound:delivery:d1',
    });
    expect(updateClipboardEventStatus('outbound:delivery:d1', {
      status: 'Delivered',
      metadata: { statusDetail: 'All targeted clients acknowledged clipboard application' },
    })).toBe(true);
    const events = getClipboardEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(expect.objectContaining({
      id: sent.id, status: 'Delivered', preview: 'shared text', replayable: true,
      metadataText: 'All targeted clients acknowledged clipboard application',
    }));
    expect(getReplayableText(sent.id)).toBe('shared text');
  });

  test('an acknowledgement before its Sent row is applied when the row appears', () => {
    expect(updateClipboardEventStatus('outbound:delivery:early', { status: 'Delivered' })).toBe(false);
    expect(getClipboardEvents()).toHaveLength(0);
    appendClipboardEvent({ direction: 'outbound', type: 'text', status: 'Sent', content: 'x',
      operationKey: 'outbound:delivery:early' });
    expect(getClipboardEvents()[0]).toEqual(
      expect.objectContaining({ status: 'Delivered', replayable: true }),
    );
  });

  test('an acknowledgement after clearing history adds no row', () => {
    appendClipboardEvent({ direction: 'outbound', type: 'text', status: 'Sent', content: 'x',
      operationKey: 'outbound:delivery:gone' });
    clearClipboardEvents();
    expect(updateClipboardEventStatus('outbound:delivery:gone', { status: 'Delivered' })).toBe(false);
    expect(getClipboardEvents()).toHaveLength(0);
    // Clearing again drops the parked update with the history.
    clearClipboardEvents();
    appendClipboardEvent({ direction: 'outbound', type: 'text', status: 'Sent', content: 'x',
      operationKey: 'outbound:delivery:gone' });
    expect(getClipboardEvents()[0].status).toBe('Sent');
  });

  test('status-only and system entries are never replayable', () => {
    const blank = appendClipboardEvent({ direction: 'outbound', type: 'text', status: 'Delivered', content: '' });
    const system = appendClipboardEvent({ direction: 'system', type: 'text', status: 'System', content: 'Shizuku connected' });
    const error = appendClipboardEvent({ direction: 'outbound', type: 'text', status: 'Error' });
    for (const event of [blank, system, error]) {
      expect(event.replayable).toBe(false);
      expect(getReplayableText(event.id)).toBeUndefined();
    }
  });
});
