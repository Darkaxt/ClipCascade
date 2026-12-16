import { Buffer } from 'buffer';
import { createFragmentAssembler, splitUtf8Fragments } from '../P2PFragments';

const SIZE = 15360;

describe('UTF-8 fragmenting', () => {
  test.each([
    ['two-byte', 'é'],
    ['three-byte', '中'],
    ['four-byte surrogate pair', '😀'],
  ])('a %s character across the 15 KiB boundary survives', (_, ch) => {
    for (let pad = 0; pad < 4; pad += 1) {
      const text = 'a'.repeat(SIZE - pad) + ch.repeat(3) + 'tail';
      const fragments = splitUtf8Fragments(text, SIZE);
      expect(fragments.length).toBeGreaterThan(1);
      for (const fragment of fragments) {
        expect(Buffer.byteLength(fragment, 'utf8')).toBeLessThanOrEqual(SIZE);
        expect(fragment).not.toContain('�');
      }
      expect(fragments.join('')).toBe(text);
    }
  });

  test('multibyte-only text round-trips through the assembler out of order', () => {
    const text = '😀中é'.repeat(10000);
    const fragments = splitUtf8Fragments(text, SIZE);
    const assembler = createFragmentAssembler({
      getMaxBytes: () => 1 << 20,
      fragmentSize: SIZE,
    });
    let result;
    const order = fragments.map((_, i) => i).reverse();
    for (const index of order) {
      result = assembler.add(
        { id: 't', totalFragments: fragments.length, index },
        fragments[index],
      );
    }
    expect(result.status).toBe('complete');
    expect(result.payload).toBe(text);
  });

  test('empty text is one empty fragment', () => {
    expect(splitUtf8Fragments('', SIZE)).toEqual(['']);
  });
});

describe('fragment assembler', () => {
  const make = (overrides = {}) =>
    createFragmentAssembler({
      getMaxBytes: () => 100,
      fragmentSize: 10,
      ...overrides,
    });

  test.each([
    [{ id: 'x', totalFragments: 0, index: 0 }],
    [{ id: 'x', totalFragments: 2, index: 2 }],
    [{ id: 'x', totalFragments: 2, index: -1 }],
    [{ id: 'x', totalFragments: 1.5, index: 0 }],
    [{ id: 'x', totalFragments: '2', index: 0 }],
    [{ id: '', totalFragments: 2, index: 0 }],
    // A declared count beyond what the byte budget allows is refused up front.
    [{ id: 'x', totalFragments: 1e9, index: 0 }],
  ])('rejects invalid metadata %j', metadata => {
    expect(make().add(metadata, 'a').status).toBe('invalid');
  });

  test('caps the bytes actually buffered', () => {
    const assembler = make();
    expect(
      assembler.add({ id: 'x', totalFragments: 3, index: 0 }, 'a'.repeat(60))
        .status,
    ).toBe('pending');
    expect(
      assembler.add({ id: 'x', totalFragments: 3, index: 1 }, 'a'.repeat(60))
        .status,
    ).toBe('overflow');
    expect(assembler.hasActive()).toBe(false);
  });

  test('a changed fragment count for the same transfer is invalid', () => {
    const assembler = make();
    assembler.add({ id: 'x', totalFragments: 3, index: 0 }, 'a');
    expect(
      assembler.add({ id: 'x', totalFragments: 4, index: 1 }, 'b').status,
    ).toBe('invalid');
  });

  test('incomplete transfers expire', () => {
    let time = 0;
    const assembler = make({ ttlMs: 1000, now: () => time });
    assembler.add({ id: 'x', totalFragments: 2, index: 0 }, 'a');
    time = 1001;
    expect(assembler.expire()).toBe(true);
    expect(assembler.hasActive()).toBe(false);
    // The late second half starts over instead of completing.
    expect(
      assembler.add({ id: 'x', totalFragments: 2, index: 1 }, 'b').status,
    ).toBe('pending');
  });

  test('the deadline runs from the last fragment', () => {
    let time = 0;
    const assembler = make({ ttlMs: 1000, now: () => time });
    assembler.add({ id: 'x', totalFragments: 3, index: 0 }, 'a');
    time = 900;
    assembler.add({ id: 'x', totalFragments: 3, index: 1 }, 'b');
    time = 1800;
    expect(assembler.expire()).toBe(false);
    expect(assembler.add({ id: 'x', totalFragments: 3, index: 2 }, 'c')).toEqual(
      expect.objectContaining({ status: 'complete' }),
    );
  });

  test('an expired transfer is reported when the next fragment arrives', () => {
    let time = 0;
    const assembler = make({ ttlMs: 1000, now: () => time });
    assembler.add({ id: 'x', totalFragments: 2, index: 0 }, 'a');
    time = 5000;
    expect(assembler.add({ id: 'y', totalFragments: 2, index: 0 }, 'a')).toEqual(
      expect.objectContaining({ status: 'pending', expired: true }),
    );
  });
});
