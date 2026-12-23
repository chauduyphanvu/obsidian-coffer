// QR codes (ISO/IEC 18004) of a text, such as a setup link for a phone's camera. Byte mode only, the smallest version
// that holds the text, and the mask the standard's scoring likes best.
import { utf8 } from './bytes.ts';

type Level = 'L' | 'M';

/** Error-correction bytes in each block, and how many blocks there are, by version from 1 (the standard's Table 9). */
const EC_BYTES: Record<Level, number[]> = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
};
const BLOCKS: Record<Level, number[]> = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
};
/** How the format bits name a level. */
const LEVEL_BITS: Record<Level, number> = { L: 1, M: 0 };

/** Level M is worth having up to this version, 97 modules a side: more of them get too small for a phone to tell apart. */
const ROOMY = 20;

/** Which modules each mask turns over, by row and column. */
const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

const sideOf = (version: number) => 17 + 4 * version;

/** Where alignment patterns are centred, across and down alike: evenly from the far edge, with the first at 6. */
function alignment(version: number): number[] {
  if (version === 1) return [];
  const n = Math.floor(version / 7) + 2;
  // Version 32 is the one whose spacing in the standard's table does not follow from its size.
  const step = version === 32 ? 26 : Math.ceil((4 * version + 4) / (2 * n - 2)) * 2;
  return [6, ...Array.from({ length: n - 1 }, (_, i) => sideOf(version) - 7 - (n - 2 - i) * step)];
}

/** The bytes a version holds, data and error correction together: what its fixed patterns leave of the square. */
function capacity(version: number): number {
  const n = alignment(version).length;
  // The three corners with their format bits and the dark module, then the two timing lines between them.
  let taken = 3 * 64 + 31 + 2 * (sideOf(version) - 16);
  // Alignment patterns are 5 by 5 everywhere but in the corners; those on row or column 6 share 5 modules with a timing line.
  if (n) taken += 25 * (n * n - 3) - 10 * (n - 2);
  if (version >= 7) taken += 36;
  return Math.floor((sideOf(version) ** 2 - taken) / 8);
}

const dataBytes = (version: number, level: Level) => capacity(version) - EC_BYTES[level][version - 1] * BLOCKS[level][version - 1];

/** How many bits the text's length is written in. */
const countBits = (version: number) => (version < 10 ? 8 : 16);

/** The smallest version that holds `length` bytes; undefined when none does. */
function versionFor(length: number, level: Level): number | undefined {
  for (let v = 1; v <= 40; v++) if (4 + countBits(v) + 8 * length <= 8 * dataBytes(v, level)) return v;
  return undefined;
}

/** Multiplies in the field of 256 the error correction works in, whose polynomial is x^8 + x^4 + x^3 + x^2 + 1. */
function times(a: number, b: number): number {
  let out = 0;
  for (let i = 7; i >= 0; i--) out = (out << 1) ^ ((out >> 7) * 0x11d) ^ (((b >> i) & 1) * a);
  return out;
}

/** The error-correction bytes of one block: what is left of it, moved up by `count` bytes, after dividing by (x - 1)(x - 2)(x - 4)… */
function correction(data: Uint8Array, count: number): Uint8Array {
  // The divisor without its leading 1, highest power first.
  const divisor = new Uint8Array(count);
  divisor[count - 1] = 1;
  for (let i = 0, root = 1; i < count; i++, root = times(root, 2)) {
    for (let j = 0; j < count; j++) divisor[j] = times(divisor[j], root) ^ (divisor[j + 1] ?? 0);
  }
  const left = new Uint8Array(count);
  for (const byte of data) {
    const factor = byte ^ left[0];
    left.copyWithin(0, 1);
    left[count - 1] = 0;
    for (let i = 0; i < count; i++) left[i] ^= times(divisor[i], factor);
  }
  return left;
}

/** The text as a version's data bytes: byte mode, the length, the text, then the filling the standard gives. */
function encode(text: Uint8Array, version: number, level: Level): Uint8Array {
  const out = new Uint8Array(dataBytes(version, level));
  let at = 0;
  const put = (value: number, bits: number) => {
    for (let i = bits - 1; i >= 0; i--, at++) if ((value >> i) & 1) out[at >> 3] |= 0x80 >> (at & 7);
  };
  put(4, 4);
  put(text.length, countBits(version));
  for (const byte of text) put(byte, 8);
  // Four zeros end the text. With the mode's four bits they come to whole bytes, so there is always room for them.
  for (let i = (at + 4) / 8, odd = false; i < out.length; i++, odd = !odd) out[i] = odd ? 0x11 : 0xec;
  return out;
}

/** The data split into blocks, a byte of each in turn, then their error correction likewise, so that a stain takes a little from every block. */
function interleave(data: Uint8Array, version: number, level: Level): Uint8Array {
  const count = BLOCKS[level][version - 1];
  const ec = EC_BYTES[level][version - 1];
  const short = Math.floor(data.length / count);
  // The last blocks hold one byte more when the data does not divide evenly.
  const shorts = count - (data.length % count);
  const blocks: Uint8Array[] = [];
  for (let i = 0, at = 0; i < count; i++) blocks.push(data.subarray(at, (at += short + (i < shorts ? 0 : 1))));
  const fixes = blocks.map((b) => correction(b, ec));
  const out: number[] = [];
  for (let i = 0; i <= short; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ec; i++) for (const f of fixes) out.push(f[i]);
  return Uint8Array.from(out);
}

/** `value` followed by what is left of it after dividing by `divisor`, which lets a reader mend it. */
function withCheck(value: number, divisor: number, bits: number): number {
  let left = value << bits;
  for (let i = 31 - Math.clz32(left); i >= bits; i--) if ((left >> i) & 1) left ^= divisor << (i - bits);
  return (value << bits) | left;
}

/** A square of modules being drawn, and which of them are fixed patterns that hold no data. */
class Grid {
  readonly dark: boolean[][];
  readonly fixed: boolean[][];
  private readonly version: number;

  constructor(version: number) {
    const side = sideOf(version);
    this.version = version;
    this.dark = Array.from({ length: side }, () => new Array<boolean>(side).fill(false));
    this.fixed = Array.from({ length: side }, () => new Array<boolean>(side).fill(false));
    this.patterns();
  }

  private fix(r: number, c: number, dark: boolean): void {
    if (!this.dark[r] || c < 0 || c >= this.dark.length) return;
    this.dark[r][c] = dark;
    this.fixed[r][c] = true;
  }

  /** Squares within squares around a centre, by how far out each is: the finders in the corners and the alignment patterns. */
  private rings(row: number, col: number, rings: boolean[]): void {
    const out = rings.length - 1;
    for (let r = -out; r <= out; r++) for (let c = -out; c <= out; c++) this.fix(row + r, col + c, rings[Math.max(Math.abs(r), Math.abs(c))]);
  }

  private patterns(): void {
    const side = this.dark.length;
    for (let i = 0; i < side; i++) {
      this.fix(6, i, i % 2 === 0);
      this.fix(i, 6, i % 2 === 0);
    }
    for (const [r, c] of [[3, 3], [3, side - 4], [side - 4, 3]]) this.rings(r, c, [true, true, false, true, false]);
    const at = alignment(this.version);
    const last = at.length - 1;
    at.forEach((r, i) =>
      at.forEach((c, j) => {
        // Three corners hold finders instead.
        if (!((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0))) this.rings(r, c, [true, false, true]);
      }),
    );
    this.format('L', 0);
    if (this.version < 7) return;
    const bits = withCheck(this.version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const [far, near] = [side - 11 + (i % 3), Math.floor(i / 3)];
      this.fix(near, far, !!((bits >> i) & 1));
      this.fix(far, near, !!((bits >> i) & 1));
    }
  }

  /** Writes the level and the mask, twice, in the places kept for them, and the one module that is always dark. */
  format(level: Level, mask: number): void {
    const side = this.dark.length;
    // Turned over in a fixed way, so that they are never all light.
    const bits = withCheck((LEVEL_BITS[level] << 3) | mask, 0x537, 10) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const dark = !!((bits >> i) & 1);
      // Around the top left finder, stepping over the timing lines; then split between the other two.
      if (i < 8) this.fix(i < 6 ? i : i + 1, 8, dark);
      else this.fix(8, i === 8 ? 7 : 14 - i, dark);
      if (i < 8) this.fix(8, side - 1 - i, dark);
      else this.fix(side - 15 + i, 8, dark);
    }
    this.fix(side - 8, 8, true);
  }

  /** Lays the bytes in pairs of columns from the right, up and down in turns, around the fixed patterns. */
  fill(bytes: Uint8Array): void {
    const side = this.dark.length;
    let at = 0;
    for (let right = side - 1, up = true; right > 0; right -= 2, up = !up) {
      // Column 6 is a timing line, which no pair includes.
      if (right === 6) right = 5;
      for (let i = 0; i < side; i++) {
        const r = up ? side - 1 - i : i;
        for (const c of [right, right - 1]) {
          if (this.fixed[r][c]) continue;
          this.dark[r][c] = !!(((bytes[at >> 3] ?? 0) >> (7 - (at & 7))) & 1);
          at++;
        }
      }
    }
  }

  /** Turns over the modules a mask names. A second time undoes it. */
  mask(mask: number): void {
    const flips = MASKS[mask];
    this.dark.forEach((row, r) => row.forEach((dark, c) => !this.fixed[r][c] && (row[c] = dark !== flips(r, c))));
  }

  /** How hard the code is to read by the standard's four rules: long runs, solid squares, false finders, and more of one shade than the other. */
  penalty(): number {
    const side = this.dark.length;
    let score = 0;
    let total = 0;
    const line = (at: (i: number) => boolean) => {
      let text = '';
      for (let i = 0; i < side; i++) text += at(i) ? '1' : '0';
      for (const run of text.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
      // The margin around the code is light too.
      const framed = `0000${text}0000`;
      for (const finder of ['00001011101', '10111010000']) {
        for (let i = framed.indexOf(finder); i >= 0; i = framed.indexOf(finder, i + 1)) score += 40;
      }
    };
    for (let i = 0; i < side; i++) {
      line((j) => this.dark[i][j]);
      line((j) => this.dark[j][i]);
      for (let j = 0; j < side; j++) {
        const dark = this.dark[i][j];
        if (dark) total++;
        if (i && j && this.dark[i - 1][j] === dark && this.dark[i][j - 1] === dark && this.dark[i - 1][j - 1] === dark) score += 3;
      }
    }
    return score + 10 * Math.floor(Math.abs(total / side ** 2 - 0.5) * 20);
  }
}

/** The QR code of `text` as rows of modules, true for a dark one, without the light margin of four that has to go around it. */
export function qrCode(text: string): boolean[][] {
  const bytes = utf8.encode(text);
  const roomy = versionFor(bytes.length, 'M');
  const level = roomy && roomy <= ROOMY ? 'M' : 'L';
  const version = level === 'M' ? roomy : versionFor(bytes.length, 'L');
  if (!version) throw new Error('This text is too long for a code');
  const grid = new Grid(version);
  grid.fill(interleave(encode(bytes, version, level), version, level));
  let best = 0;
  let least = Infinity;
  for (let mask = 0; mask < MASKS.length; mask++) {
    grid.mask(mask);
    grid.format(level, mask);
    const score = grid.penalty();
    if (score < least) [best, least] = [mask, score];
    grid.mask(mask);
  }
  grid.mask(best);
  grid.format(level, best);
  return grid.dark;
}
