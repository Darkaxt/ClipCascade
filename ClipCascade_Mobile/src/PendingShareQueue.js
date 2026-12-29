// A share queued natively while the runner was not ready is sent only if it
// becomes sendable within this time; otherwise the user is told.
export const PENDING_SHARE_MAX_AGE_MS = 120000;

const SHARE_TYPES = {
  SHARED_TEXT: { key: 'text', type: 'text' },
  SHARED_IMAGE: { key: 'image', type: 'image' },
  SHARED_FILES: { key: 'files', type: 'files' },
};

// Shares taken from the native queue wait here until the transport can send
// them. One queue belongs to one runner; each share it takes is either
// delivered or reported as not sent, once.
//   takeNative()         returns and removes the natively queued shares
//   isConnected()        whether the transport can send now
//   deliver(type, value) sends one share
//   reportNotSent(type)  tells the user about one unsent share; never throws
export const createPendingShareQueue = ({
  takeNative,
  isConnected,
  deliver,
  reportNotSent,
  warn,
}) => {
  let held = [];
  let ready = false;
  let takeChain = Promise.resolve();
  let processing = null;

  const drain = () => {
    if (processing) {
      return processing;
    }
    if (held.length === 0) {
      return Promise.resolve();
    }
    const current = (async () => {
      await Promise.resolve(); // let the assignment below happen first
      try {
        while (held.length > 0) {
          const item = held[0];
          const age = Date.now() - Number(item.receivedAt);
          if (!(age <= PENDING_SHARE_MAX_AGE_MS)) {
            held.shift();
            await reportNotSent(SHARE_TYPES[item.event].type);
            continue;
          }
          if (!ready || !isConnected()) {
            return;
          }
          held.shift();
          await deliver(SHARE_TYPES[item.event].type, item.value);
        }
      } finally {
        if (processing === current) {
          processing = null;
        }
      }
    })();
    processing = current;
    return current;
  };

  // Serialised: each take removes what it returns, so a share is
  // delivered once.
  const take = () => {
    takeChain = takeChain
      .then(async () => {
        const items = (await takeNative()) || [];
        for (const item of Array.isArray(items) ? items : []) {
          const shareType = SHARE_TYPES[item?.event];
          if (shareType && item.key === shareType.key && item.value) {
            held.push(item);
          }
        }
      })
      .catch(error => {
        warn('failed to take pending shares', error);
      })
      .then(() => drain());
    return takeChain;
  };

  return {
    take,
    drain,
    hasHeld() {
      return held.length > 0;
    },
    // The runner can send from now on: take what was queued before that.
    start() {
      ready = true;
      return take();
    },
    async reportUnsent() {
      const unsent = held;
      held = [];
      for (const item of unsent) {
        await reportNotSent(SHARE_TYPES[item.event].type);
      }
    },
  };
};
