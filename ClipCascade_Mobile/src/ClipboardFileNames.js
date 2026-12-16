// Give each outbound file a unique name so files with the same basename from
// different folders are all sent ("name.ext", "name (1).ext", ...).
export const disambiguateFileName = (name, used) => {
  const base = String(name || 'file');
  let candidate = base;
  if (used.has(candidate)) {
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const extension = dot > 0 ? base.slice(dot) : '';
    for (let n = 1; used.has(candidate); n += 1) {
      candidate = `${stem} (${n})${extension}`;
    }
  }
  used.add(candidate);
  return candidate;
};
