export const CLIPBOARD_EVENT_LOG_LIMIT = 50;
export const CLIPBOARD_REPLAY_CACHE_LIMIT_BYTES = 8 * 1024 * 1024;
const TEXT_PREVIEW_LIMIT = 48;

let events = [];
let listeners = new Set();
let replayTextByEventId = new Map();
let replayTextBytes = 0;
// Status updates that arrived before their event (out-of-order acks).
let pendingStatusByKey = new Map();
const PENDING_STATUS_LIMIT = 64;

const now = () => Date.now();

export const formatBytes = value => {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '';
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};

const normalizeText = content => String(content ?? '').replace(/\s+/g, ' ').trim();

const truncateText = text => {
  if (text.length <= TEXT_PREVIEW_LIMIT) {
    return text;
  }

  return `${text.slice(0, TEXT_PREVIEW_LIMIT)}...`;
};

const buildFilesPreview = metadata => {
  const fileNames = Array.isArray(metadata?.fileNames) ? metadata.fileNames : [];
  const fileCount =
    Number.isFinite(Number(metadata?.fileCount)) && Number(metadata.fileCount) > 0
      ? Number(metadata.fileCount)
      : fileNames.length;

  if (fileNames.length > 0) {
    const shownNames = fileNames.slice(0, 3).join(', ');
    const suffix = fileNames.length > 3 ? ', ...' : '';
    return `${fileCount} ${fileCount === 1 ? 'file' : 'files'}: ${shownNames}${suffix}`;
  }

  return `${fileCount || 1} ${fileCount === 1 ? 'file' : 'files'}`;
};

export const buildClipboardEventPreview = ({ type, content, metadata = {} }) => {
  if (type === 'image') {
    return 'Image';
  }

  if (type === 'files') {
    return buildFilesPreview(metadata);
  }

  const preview = truncateText(normalizeText(content));
  return preview || 'Text';
};

const buildMetadataText = (type, metadata = {}) => {
  if (metadata.statusDetail) {
    return metadata.statusDetail;
  }

  if (type === 'image' || type === 'files') {
    return formatBytes(metadata.sizeBytes);
  }

  return '';
};

const notifyListeners = () => {
  const snapshot = getClipboardEvents();
  listeners.forEach(listener => listener(snapshot));
};

const utf8ByteLength = value => {
  let byteLength = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint <= 0x7f) {
      byteLength += 1;
    } else if (codePoint <= 0x7ff) {
      byteLength += 2;
    } else if (codePoint <= 0xffff) {
      byteLength += 3;
    } else {
      byteLength += 4;
    }
  }
  return byteLength;
};

const removeReplayText = eventId => {
  const cached = replayTextByEventId.get(eventId);
  if (!cached) {
    return;
  }

  replayTextBytes -= cached.sizeBytes;
  replayTextByEventId.delete(eventId);
};

const storeReplayText = (eventId, type, content, status) => {
  removeReplayText(eventId);
  // Status-only and system entries carry no clipboard payload to replay.
  if (
    type !== 'text' ||
    status === 'System' ||
    content === undefined ||
    content === null
  ) {
    return;
  }

  const text = String(content);
  if (text === '') {
    return;
  }
  const sizeBytes = utf8ByteLength(text);
  if (sizeBytes > CLIPBOARD_REPLAY_CACHE_LIMIT_BYTES) {
    return;
  }

  replayTextByEventId.set(eventId, { text, sizeBytes });
  replayTextBytes += sizeBytes;

  while (replayTextBytes > CLIPBOARD_REPLAY_CACHE_LIMIT_BYTES) {
    const oldestEventId = replayTextByEventId.keys().next().value;
    removeReplayText(oldestEventId);
  }
};

const pruneReplayText = () => {
  const retainedEventIds = new Set(events.map(event => event.id));
  for (const eventId of replayTextByEventId.keys()) {
    if (!retainedEventIds.has(eventId)) {
      removeReplayText(eventId);
    }
  }
};

const toPublicEvent = event => {
  const { operationKey, ...publicEvent } = event;
  return {
    ...publicEvent,
    replayable: replayTextByEventId.has(event.id),
  };
};

export const appendClipboardEvent = eventInput => {
  const event = {
    id:
      eventInput.id ||
      `${now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: eventInput.timestamp || now(),
    direction: eventInput.direction || 'system',
    type: eventInput.type || 'text',
    status: eventInput.status || 'Detected',
    preview: buildClipboardEventPreview(eventInput),
    metadataText: buildMetadataText(eventInput.type, eventInput.metadata),
    operationKey: eventInput.operationKey,
  };

  if (event.operationKey) {
    const existingIndex = events.findIndex(
      existingEvent => existingEvent.operationKey === event.operationKey,
    );

    if (existingIndex !== -1) {
      const existingEvent = events[existingIndex];
      const updatedEvent = {
        ...existingEvent,
        ...event,
        id: existingEvent.id,
      };
      events = [
        updatedEvent,
        ...events.filter((_, index) => index !== existingIndex),
      ].slice(0, CLIPBOARD_EVENT_LOG_LIMIT);
      storeReplayText(
        updatedEvent.id,
        eventInput.type,
        eventInput.content,
        updatedEvent.status,
      );
      pruneReplayText();
      notifyListeners();
      return toPublicEvent(updatedEvent);
    }
  }

  if (event.operationKey && pendingStatusByKey.has(event.operationKey)) {
    const pending = pendingStatusByKey.get(event.operationKey);
    pendingStatusByKey.delete(event.operationKey);
    applyStatus(event, pending);
  }

  events = [event, ...events].slice(0, CLIPBOARD_EVENT_LOG_LIMIT);
  storeReplayText(event.id, eventInput.type, eventInput.content, event.status);
  pruneReplayText();
  notifyListeners();
  return toPublicEvent(event);
};

const applyStatus = (event, { status, metadata }) => {
  event.status = status;
  if (metadata?.statusDetail) {
    event.metadataText = metadata.statusDetail;
  }
};

// Change only the status of the event recorded under operationKey, keeping
// its preview, position and replay payload. An update for an event not yet
// recorded is kept and applied when that event is appended; an update for an
// event removed by clearing history is dropped with the history.
export const updateClipboardEventStatus = (operationKey, update) => {
  if (!operationKey) {
    return false;
  }
  const index = events.findIndex(event => event.operationKey === operationKey);
  if (index === -1) {
    pendingStatusByKey.delete(operationKey);
    pendingStatusByKey.set(operationKey, update);
    while (pendingStatusByKey.size > PENDING_STATUS_LIMIT) {
      pendingStatusByKey.delete(pendingStatusByKey.keys().next().value);
    }
    return false;
  }
  const updated = { ...events[index] };
  applyStatus(updated, update);
  events = events.map((event, i) => (i === index ? updated : event));
  notifyListeners();
  return true;
};

export const getClipboardEvents = () =>
  events.map(event => ({ ...toPublicEvent(event) }));

export const getReplayableText = eventId =>
  replayTextByEventId.get(eventId)?.text;

export const clearClipboardEvents = () => {
  events = [];
  replayTextByEventId = new Map();
  replayTextBytes = 0;
  pendingStatusByKey = new Map();
  notifyListeners();
};

export const subscribeClipboardEvents = listener => {
  listeners.add(listener);
  listener(getClipboardEvents());
  return () => {
    listeners.delete(listener);
  };
};
