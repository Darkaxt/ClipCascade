import { Buffer } from 'buffer';

// Split a string into UTF-8 fragments of at most `size` bytes, cutting only at
// code-point boundaries so each fragment decodes on its own. The joined
// fragments equal the input (wire format unchanged: payload strings joined).
export const splitUtf8Fragments = (value, size) => {
  if (!Number.isInteger(size) || size < 4) {
    throw new Error('Fragment size must be at least 4 bytes');
  }
  const bytes = Buffer.from(String(value), 'utf8');
  const fragments = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + size, bytes.length);
    // Never end inside a multibyte sequence (continuation bytes are 10xxxxxx).
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    fragments.push(bytes.toString('utf8', start, end));
    start = end;
  }
  return fragments.length > 0 ? fragments : [''];
};

// Reassemble one fragmented transfer at a time with validated metadata, a
// cap on the bytes actually buffered and expiry of incomplete transfers.
export const createFragmentAssembler = ({
  getMaxBytes,
  fragmentSize,
  ttlMs = 60000,
  now = Date.now,
}) => {
  let active = null;
  const maxFragments = () =>
    Math.ceil(getMaxBytes() / Math.max(1, fragmentSize - 3)) + 1;

  return {
    reset() {
      active = null;
    },
    maxBytes() {
      return getMaxBytes();
    },
    hasActive() {
      return active !== null;
    },
    expire() {
      if (active && now() - active.lastAt > ttlMs) {
        active = null;
        return true;
      }
      return false;
    },
    add(metadata, payload) {
      const id = metadata?.id;
      const total = metadata?.totalFragments;
      const index = metadata?.index;
      if (
        typeof id !== 'string' || id.length === 0 || id.length > 128 ||
        !Number.isInteger(total) || total < 1 || total > maxFragments() ||
        !Number.isInteger(index) || index < 0 || index >= total
      ) {
        return { status: 'invalid' };
      }
      const expired = this.expire();
      if (!active || active.id !== id) {
        active = { id, total, parts: new Map(), bytes: 0, lastAt: now() };
      } else if (active.total !== total) {
        active = null;
        return { status: 'invalid' };
      }
      const text = String(payload);
      const bytes = Buffer.byteLength(text, 'utf8');
      const previous = active.parts.get(index);
      const nextBytes =
        active.bytes + bytes -
        (previous === undefined ? 0 : Buffer.byteLength(previous, 'utf8'));
      if (nextBytes > getMaxBytes()) {
        active = null;
        return { status: 'overflow' };
      }
      active.parts.set(index, text);
      active.bytes = nextBytes;
      // The deadline runs from the last fragment, so a slow but live transfer completes.
      active.lastAt = now();
      if (active.parts.size < total) {
        return { status: 'pending', received: active.parts.size, total, expired };
      }
      const parts = active.parts;
      active = null;
      let joined = '';
      for (let i = 0; i < total; i += 1) {
        joined += parts.get(i);
      }
      return { status: 'complete', payload: joined, expired };
    },
  };
};
