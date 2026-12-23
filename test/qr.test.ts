import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qrCode } from '../src/core/qr.ts';
import { defaultSettings, encodeSetupCode, setupLink } from '../src/plugin/settings.ts';

// A reader of QR codes written from the standard, ISO/IEC 18004, that shares nothing with the encoder: its tables are the
// standard's own (Annex E for alignment patterns, Table 9 for blocks), where the encoder works both out.

const ALIGNMENT = [
  [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
  [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90], [6, 28, 50, 72, 94], [6, 26, 50, 74, 98], [6, 30, 54, 78, 102], [6, 28, 54, 80, 106], [6, 32, 58, 84, 110], [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118], [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126], [6, 26, 52, 78, 104, 130], [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146], [6, 30, 54, 78, 102, 126, 150], [6, 24, 50, 76, 102, 128, 154], [6, 28, 54, 80, 106, 132, 158], [6, 32, 58, 84, 110, 136, 162], [6, 26, 54, 82, 110, 138, 166],
  [6, 30, 58, 86, 114, 142, 170],
];

/** By version: groups of [blocks, bytes in each, of which data]. */
const TABLE_9: Record<'L' | 'M', number[][][]> = {
  L: [
    [[1, 26, 19]], [[1, 44, 34]], [[1, 70, 55]], [[1, 100, 80]], [[1, 134, 108]], [[2, 86, 68]], [[2, 98, 78]], [[2, 121, 97]], [[2, 146, 116]], [[2, 86, 68], [2, 87, 69]],
    [[4, 101, 81]], [[2, 116, 92], [2, 117, 93]], [[4, 133, 107]], [[3, 145, 115], [1, 146, 116]], [[5, 109, 87], [1, 110, 88]], [[5, 122, 98], [1, 123, 99]], [[1, 135, 107], [5, 136, 108]],
    [[5, 150, 120], [1, 151, 121]], [[3, 141, 113], [4, 142, 114]], [[3, 135, 107], [5, 136, 108]], [[4, 144, 116], [4, 145, 117]], [[2, 139, 111], [7, 140, 112]], [[4, 151, 121], [5, 152, 122]],
    [[6, 147, 117], [4, 148, 118]], [[8, 132, 106], [4, 133, 107]], [[10, 142, 114], [2, 143, 115]], [[8, 152, 122], [4, 153, 123]], [[3, 147, 117], [10, 148, 118]], [[7, 146, 116], [7, 147, 117]],
    [[5, 145, 115], [10, 146, 116]], [[13, 145, 115], [3, 146, 116]], [[17, 145, 115]], [[17, 145, 115], [1, 146, 116]], [[13, 145, 115], [6, 146, 116]], [[12, 151, 121], [7, 152, 122]],
    [[6, 151, 121], [14, 152, 122]], [[17, 152, 122], [4, 153, 123]], [[4, 152, 122], [18, 153, 123]], [[20, 147, 117], [4, 148, 118]], [[19, 148, 118], [6, 149, 119]],
  ],
  M: [
    [[1, 26, 16]], [[1, 44, 28]], [[1, 70, 44]], [[2, 50, 32]], [[2, 67, 43]], [[4, 43, 27]], [[4, 49, 31]], [[2, 60, 38], [2, 61, 39]], [[3, 58, 36], [2, 59, 37]], [[4, 69, 43], [1, 70, 44]],
    [[1, 80, 50], [4, 81, 51]], [[6, 58, 36], [2, 59, 37]], [[8, 59, 37], [1, 60, 38]], [[4, 64, 40], [5, 65, 41]], [[5, 65, 41], [5, 66, 42]], [[7, 73, 45], [3, 74, 46]], [[10, 74, 46], [1, 75, 47]],
    [[9, 69, 43], [4, 70, 44]], [[3, 70, 44], [11, 71, 45]], [[3, 67, 41], [13, 68, 42]],
  ],
};

/** What is left of `value` after dividing by `by`, both read as polynomials over bits. */
function remainder(value: number, by: number): number {
  const degree = (n: number) => n.toString(2).length;
  while (value && degree(value) >= degree(by)) value ^= by << (degree(value) - degree(by));
  return value;
}

// Powers and logarithms of the field of 256.
const EXP: number[] = [1];
for (let i = 1; i < 255; i++) EXP.push((EXP[i - 1] << 1) ^ (EXP[i - 1] & 0x80 ? 0x11d : 0));
const LOG = new Map(EXP.map((x, i) => [x, i]));
const mul = (a: number, b: number) => (a && b ? EXP[(LOG.get(a)! + LOG.get(b)!) % 255] : 0);

interface Read {
  text: string;
  version: number;
  level: 'L' | 'M';
  mask: number;
}

function read(rows: boolean[][]): Read {
  const side = rows.length;
  const version = (side - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 40, `a side of ${side}`);
  assert.ok(rows.every((r) => r.length === side), 'square');
  const at = (x: number, y: number) => (rows[y][x] ? 1 : 0);
  const known = new Set<string>();
  const expect = (x: number, y: number, dark: boolean, what: string) => {
    known.add(`${x},${y}`);
    assert.equal(rows[y][x], dark, `${what} at ${x},${y}`);
  };

  // Finder patterns with their light edge, in three corners.
  const FINDER = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [left, top] of [[0, 0], [side - 7, 0], [0, side - 7]]) {
    for (let y = top - 1; y <= top + 7; y++) {
      for (let x = left - 1; x <= left + 7; x++) if (x >= 0 && y >= 0 && x < side && y < side) expect(x, y, FINDER[y - top]?.[x - left] === '1', 'finder');
    }
  }
  for (let i = 8; i < side - 8; i++) {
    expect(i, 6, i % 2 === 0, 'timing');
    expect(6, i, i % 2 === 0, 'timing');
  }
  const SMALL = ['11111', '10001', '10101', '10001', '11111'];
  const centres = ALIGNMENT[version - 1];
  for (const cy of centres) {
    for (const cx of centres) {
      if ((cx < 9 && cy < 9) || (cx < 9 && cy > side - 10) || (cx > side - 10 && cy < 9)) continue;
      SMALL.forEach((line, dy) => [...line].forEach((bit, dx) => expect(cx + dx - 2, cy + dy - 2, bit === '1', 'alignment')));
    }
  }

  // Format bits, most significant first: one copy around the top left corner, one split over the others (Figure 25).
  const first: [number, number][] = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  const second: [number, number][] = [];
  for (let i = 0; i < 7; i++) second.push([8, side - 1 - i]);
  for (let i = 0; i < 8; i++) second.push([side - 8 + i, 8]);
  const bitsAt = (places: [number, number][]) => places.reduce((n, [x, y]) => (known.add(`${x},${y}`), (n << 1) | at(x, y)), 0);
  const format = bitsAt(first);
  assert.equal(bitsAt(second), format, 'both copies of the format bits agree');
  expect(8, side - 8, true, 'the dark module');
  const plain = format ^ 0b101010000010010;
  assert.equal(remainder(plain, 0b10100110111), 0, 'the format bits check out');
  const level = ({ 1: 'L', 0: 'M' } as Record<number, 'L' | 'M'>)[plain >> 13];
  assert.ok(level, 'level L or M');
  const mask = (plain >> 10) & 7;

  if (version >= 7) {
    const [below, beside]: [number, number][][] = [[], []];
    for (let i = 17; i >= 0; i--) {
      below.push([Math.floor(i / 3), side - 11 + (i % 3)]);
      beside.push([side - 11 + (i % 3), Math.floor(i / 3)]);
    }
    const bits = bitsAt(below);
    assert.equal(bitsAt(beside), bits, 'both copies of the version agree');
    assert.equal(remainder(bits, 0b1111100100101), 0, 'the version bits check out');
    assert.equal(bits >> 12, version);
  }

  // The rest is data, two columns at a time from the right, up first (Table 10 for the masks: i is the row, j the column).
  const flipped = [
    (i: number, j: number) => (i + j) % 2,
    (i: number) => i % 2,
    (_: number, j: number) => j % 3,
    (i: number, j: number) => (i + j) % 3,
    (i: number, j: number) => ((i >> 1) + Math.trunc(j / 3)) % 2,
    (i: number, j: number) => ((i * j) % 2) + ((i * j) % 3),
    (i: number, j: number) => (((i * j) % 2) + ((i * j) % 3)) % 2,
    (i: number, j: number) => (((i * j) % 3) + ((i + j) % 2)) % 2,
  ][mask];
  const columns = Array.from({ length: side }, (_, i) => side - 1 - i).filter((x) => x !== 6);
  const bits: number[] = [];
  for (let pair = 0; pair < columns.length; pair += 2) {
    const ys = Array.from({ length: side }, (_, i) => ((pair / 2) % 2 ? i : side - 1 - i));
    for (const y of ys) for (const x of [columns[pair], columns[pair + 1]]) if (!known.has(`${x},${y}`)) bits.push(at(x, y) ^ (flipped(y, x) === 0 ? 1 : 0));
  }
  const bytes = Array.from({ length: bits.length >> 3 }, (_, i) => Number.parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2));
  assert.ok(bits.slice(bytes.length * 8).every((b) => b === 0), 'the modules left over are light before the mask');

  const blocks = TABLE_9[level][version - 1].flatMap(([n, total, data]) => Array.from({ length: n }, () => ({ total, data, bytes: [] as number[] })));
  assert.equal(bytes.length, blocks.reduce((n, b) => n + b.total, 0), 'as many bytes as the version holds');
  const queue = [...bytes];
  for (let i = 0; blocks.some((b) => i < b.data); i++) for (const b of blocks) if (i < b.data) b.bytes.push(queue.shift()!);
  while (queue.length) for (const b of blocks) b.bytes.push(queue.shift()!);
  const message: number[] = [];
  for (const b of blocks) {
    // A block without errors is zero at every root its error correction was made with.
    for (let i = 0; i < b.total - b.data; i++) assert.equal(b.bytes.reduce((sum, x) => mul(sum, EXP[i]) ^ x, 0), 0, 'the error correction checks out');
    message.push(...b.bytes.slice(0, b.data));
  }

  const stream = message.map((x) => x.toString(2).padStart(8, '0')).join('');
  assert.equal(stream.slice(0, 4), '0100', 'byte mode');
  const counted = version < 10 ? 8 : 16;
  const length = Number.parseInt(stream.slice(4, 4 + counted), 2);
  const start = 4 + counted;
  const text = Uint8Array.from({ length }, (_, i) => Number.parseInt(stream.slice(start + 8 * i, start + 8 * i + 8), 2));
  const rest = stream.slice(start + 8 * length);
  assert.equal(rest.slice(0, 4), '0000', 'zeros end the text');
  assert.equal(rest.slice(4), '1110110000010001'.repeat(rest.length).slice(0, rest.length - 4), 'the filling');
  return { text: new TextDecoder('utf-8', { fatal: true }).decode(text), version, level, mask };
}

/** Text of `n` characters as a setup link has them, the same for the same `n`. */
function linkLike(n: number): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789%-_.';
  let seed = n + 1;
  let out = 'obsidian://coffer?setup=coffer2.';
  while (out.length < n) out += letters[(seed = (seed * 48271) % 2147483647) % letters.length];
  return out.slice(0, n);
}

test('qr: every length reads back exactly, over every version up to the longest link, with every mask', () => {
  const versions = new Set<number>();
  const masks = new Set<number>();
  for (let n = 0; n <= 1000; n += n < 60 ? 1 : 13) {
    const got = read(qrCode(linkLike(n)));
    assert.equal(got.text, linkLike(n));
    versions.add(got.version);
    masks.add(got.mask);
  }
  assert.deepEqual([...masks].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (let v = 1; v <= 20; v++) assert.ok(versions.has(v), `version ${v}`);
});

test('qr: each version is used up to its last byte, and the next one starts after it', () => {
  let from = 0;
  for (let version = 1; version <= 40; version++) {
    const level = version <= 20 ? 'M' : 'L';
    const room = TABLE_9[level][version - 1].reduce((n, [blocks, , data]) => n + blocks * data, 0) - (version < 10 ? 2 : 3);
    const full = read(qrCode(linkLike(room)));
    assert.deepEqual([full.text, full.version, full.level], [linkLike(room), version, level]);
    from = room;
  }
  assert.throws(() => qrCode('x'.repeat(from + 1)), /too long/);
});

test('qr: a long text gives up some error correction rather than making the modules smaller', () => {
  assert.deepEqual([600, 666, 667, 858, 859].map((n) => read(qrCode(linkLike(n)))).map((r) => [r.level, r.version]), [['M', 19], ['M', 20], ['L', 18], ['L', 20], ['L', 21]]);
});

test('qr: letters beyond ASCII are written as UTF-8', () => {
  for (const text of ['', 'é', 'Ghi chú của Vũ', 'Œuvres complètes – « été »', '日本語のノート 📓', 'naïve café '.repeat(40)]) assert.equal(read(qrCode(text)).text, text);
});

test('qr: a real setup link reads back exactly, in a code a phone can take in', async () => {
  const keys: Record<string, string> = { ak: '0123456789abcdef0123456789abcdef', sk: '0123456789abcdef'.repeat(4), pp: 'a passphrase' };
  const s = { ...defaultSettings(false), endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com', bucket: 'my-notes', prefix: 'Vũ-notes', accessKeySecret: 'ak', secretKeySecret: 'sk', passphraseSecret: 'pp' };
  const link = setupLink(await encodeSetupCode(s, (n) => keys[n] ?? '', undefined, 1000));
  assert.ok(link.length > 550 && link.length < 900, `${link.length} characters`);
  const got = read(qrCode(link));
  assert.equal(got.text, link);
  assert.ok(got.version <= 20);
});

/** The standard's four rules for how hard a masked code is to read (7.8.3), counted module by module. */
function hardness(rows: boolean[][]): number {
  const side = rows.length;
  const all = (n: number) => Array.from({ length: n }, (_, i) => i);
  const lines = [...rows, ...all(side).map((x) => rows.map((r) => r[x]))];
  let score = 0;
  for (const line of lines) {
    let run = 0;
    line.forEach((dark, i) => {
      run = dark === line[i - 1] ? run + 1 : 1;
      score += run === 5 ? 3 : run > 5 ? 1 : 0;
    });
    const dark = (i: number) => line[i] ?? false;
    for (let i = 0; i <= side - 7; i++) {
      if (![1, 0, 1, 1, 1, 0, 1].every((want, j) => dark(i + j) === !!want)) continue;
      if (![1, 2, 3, 4].some((j) => dark(i - j))) score += 40;
      if (![7, 8, 9, 10].some((j) => dark(i + j))) score += 40;
    }
  }
  for (const y of all(side - 1)) for (const x of all(side - 1)) if (new Set([rows[y][x], rows[y][x + 1], rows[y + 1][x], rows[y + 1][x + 1]]).size === 1) score += 3;
  const share = (100 * rows.flat().filter(Boolean).length) / side ** 2;
  return score + 10 * Math.floor(Math.abs(share - 50) / 5);
}

test('qr: the mask is the one the standard scores best', () => {
  const FLIPS = [
    (i: number, j: number) => (i + j) % 2, (i: number) => i % 2, (_: number, j: number) => j % 3, (i: number, j: number) => (i + j) % 3, (i: number, j: number) => ((i >> 1) + Math.trunc(j / 3)) % 2,
    (i: number, j: number) => ((i * j) % 2) + ((i * j) % 3), (i: number, j: number) => (((i * j) % 2) + ((i * j) % 3)) % 2, (i: number, j: number) => (((i * j) % 3) + ((i + j) % 2)) % 2,
  ];
  for (const n of [17, 90, 640]) {
    const rows = qrCode(linkLike(n));
    const side = rows.length;
    const { level, mask, version } = read(rows);
    const centres = ALIGNMENT[version - 1];
    const fixed = (y: number, x: number) =>
      (x < 9 && y < 9) || (x < 9 && y > side - 9) || (x > side - 9 && y < 9) || x === 6 || y === 6 || (version >= 7 && ((x < 6 && y > side - 12) || (y < 6 && x > side - 12))) ||
      centres.some((cy) => centres.some((cx) => !((cx < 9 && cy < 9) || (cx < 9 && cy > side - 10) || (cx > side - 10 && cy < 9)) && Math.abs(cx - x) < 3 && Math.abs(cy - y) < 3));
    const scores = FLIPS.map((flip, m) => {
      const other = rows.map((row, y) => row.map((dark, x) => (fixed(y, x) ? dark : (dark !== (FLIPS[mask](y, x) === 0)) !== (flip(y, x) === 0))));
      const named = ((level === 'L' ? 1 : 0) << 3) | m;
      const bits = ((named << 10) | remainder(named << 10, 0b10100110111)) ^ 0b101010000010010;
      for (let i = 0; i < 15; i++) {
        const dark = !!((bits >> (14 - i)) & 1);
        const [x, y] = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]][i];
        other[y][x] = dark;
        if (i < 7) other[side - 1 - i][8] = dark;
        else other[8][side - 15 + i] = dark;
      }
      return hardness(other);
    });
    assert.equal(scores[mask], hardness(rows));
    assert.equal(scores[mask], Math.min(...scores), `${n} characters: ${scores.join(', ')} with mask ${mask}`);
  }
});
