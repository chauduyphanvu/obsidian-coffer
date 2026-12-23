import { ext } from './paths.ts';

const MAX_D = 2000;

/** Myers O(ND) LCS on sub-slices `x[x0..x1)` and `y[y0..y1)`, writing matched `y` indices into `match`. False when edit distance exceeds `MAX_D`. */
function myersRange(x: Int32Array, x0: number, x1: number, y: Int32Array, y0: number, y1: number, match: Int32Array): boolean {
  let pre = 0;
  while (x0 + pre < x1 && y0 + pre < y1 && x[x0 + pre] === y[y0 + pre]) {
    match[x0 + pre] = y0 + pre;
    pre++;
  }
  let suf = 0;
  while (suf < x1 - x0 - pre && suf < y1 - y0 - pre && x[x1 - 1 - suf] === y[y1 - 1 - suf]) {
    match[x1 - 1 - suf] = y1 - 1 - suf;
    suf++;
  }
  const bx = x0 + pre;
  const by = y0 + pre;
  const N = x1 - x0 - pre - suf;
  const M = y1 - y0 - pre - suf;
  if (N === 0 || M === 0) return true;

  // Myers O(ND), keeping the frontier of every step for the walk back.
  const max = Math.min(N + M, MAX_D);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let xx = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let yy = xx - k;
      while (xx < N && yy < M && x[bx + xx] === y[by + yy]) {
        xx++;
        yy++;
      }
      v[off + k] = xx;
      if (xx >= N && yy >= M) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return false;

  let xx = N;
  let yy = M;
  for (let d = found; d > 0; d--) {
    const vv = trace[d];
    const o = d + 1;
    const k = xx - yy;
    const pk = k === -d || (k !== d && vv[o + k - 1] < vv[o + k + 1]) ? k + 1 : k - 1;
    const px = vv[o + pk];
    const snakeStart = pk === k + 1 ? px : px + 1;
    while (xx > snakeStart) {
      xx--;
      yy--;
      match[bx + xx] = by + yy;
    }
    xx = px;
    yy = px - pk;
  }
  while (xx > 0) {
    xx--;
    yy--;
    match[bx + xx] = by + yy;
  }
  return true;
}

/** Longest increasing subsequence of `pairs` (sorted by `xi`) by `yi`, in O(K log K), for Patience anchor splitting. */
function uniqueAnchors(x: Int32Array, x0: number, x1: number, y: Int32Array, y0: number, y1: number): [number, number][] {
  const xPos = new Map<number, number>();
  for (let i = x0; i < x1; i++) {
    const id = x[i];
    xPos.set(id, xPos.has(id) ? -1 : i);
  }
  const yPos = new Map<number, number>();
  for (let j = y0; j < y1; j++) {
    const id = y[j];
    const xi = xPos.get(id);
    if (xi === undefined || xi < 0) continue;
    yPos.set(id, yPos.has(id) ? -1 : j);
  }
  const pairs: [number, number][] = [];
  for (const [id, yi] of yPos) if (yi >= 0) pairs.push([xPos.get(id)!, yi]);
  if (!pairs.length) return pairs;
  pairs.sort((a, b) => a[0] - b[0]);

  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    const yi = pairs[i][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < yi) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out: [number, number][] = [];
  for (let k = tails[tails.length - 1]; k >= 0; k = prev[k]) out.push(pairs[k]);
  out.reverse();
  return out;
}

/** For each index of `x`, the index in `y` it is matched to in a longest common subsequence, or -1. Null when the inputs differ too much. */
function lcsMatch(x: Int32Array, y: Int32Array): Int32Array | null {
  const n = x.length;
  const m = y.length;
  const match = new Int32Array(n).fill(-1);
  let pre = 0;
  while (pre < n && pre < m && x[pre] === y[pre]) {
    match[pre] = pre;
    pre++;
  }
  let suf = 0;
  while (suf < n - pre && suf < m - pre && x[n - 1 - suf] === y[m - 1 - suf]) {
    match[n - 1 - suf] = m - 1 - suf;
    suf++;
  }
  const N = n - pre - suf;
  const M = m - pre - suf;
  if (N === 0 || M === 0) return match;

  // Try exact Myers first whenever the length difference can fit within MAX_D; only fall back to Patience
  // unique-token anchor splitting when Myers cannot finish within MAX_D (e.g. a 2,500-line paste alongside an edit).
  if (Math.abs(N - M) <= MAX_D && myersRange(x, pre, n - suf, y, pre, m - suf, match)) return match;
  match.fill(-1, pre, n - suf);
  const anchors = uniqueAnchors(x, pre, n - suf, y, pre, m - suf);
  if (!anchors.length) return null;
  let cx = pre;
  let cy = pre;
  for (const [ax, ay] of anchors) {
    if (!myersRange(x, cx, ax, y, cy, ay, match)) return null;
    match[ax] = ay;
    cx = ax + 1;
    cy = ay + 1;
  }
  return myersRange(x, cx, n - suf, y, cy, m - suf, match) ? match : null;
}

function sliceEq(a: Int32Array, a0: number, a1: number, b: Int32Array, b0: number, b1: number): boolean {
  if (a1 - a0 !== b1 - b0) return false;
  for (let i = 0; i < a1 - a0; i++) if (a[a0 + i] !== b[b0 + i]) return false;
  return true;
}

/**
 * `s` cut after each newline, which stays at the end of its line; '' gives ['']. What `s.split(/(?<=\n)/)` returns,
 * without a lookbehind: iOS before 16.4 cannot run one.
 */
export function splitLines(s: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let nl = s.indexOf('\n'); nl !== -1; nl = s.indexOf('\n', start)) {
    out.push(s.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < s.length || !out.length) out.push(s.slice(start));
  return out;
}

/** One maximal changed span from base `O[o0..o1)` to side `S[s0..s1)`. */
interface DiffChunk {
  o0: number;
  o1: number;
  s0: number;
  s1: number;
}

function diffChunks(oLen: number, sLen: number, match: Int32Array): DiffChunk[] {
  const out: DiffChunk[] = [];
  let i = 0;
  let j = 0;
  while (i < oLen || j < sLen) {
    while (i < oLen && match[i] === j) {
      i++;
      j++;
    }
    const o0 = i;
    const s0 = j;
    while (i < oLen && match[i] < 0) i++;
    j = i < oLen ? match[i] : sLen;
    if (i > o0 || j > s0) out.push({ o0, o1: i, s0, s1: j });
  }
  return out;
}

/**
 * Two line-level diff spans interfere unless they are strictly separated by an unchanged base line, OR both replace/delete
 * non-empty disjoint base line spans (e.g. `[0, 1)` and `[1, 2)` — editing adjacent independent lines). A zero-length
 * insertion touching an edited line's boundary (`[1, 2)` and `[2, 2)`) still interferes and goes to `inner`.
 */
const spansInterfere = (a0: number, a1: number, b0: number, b1: number) =>
  !(a1 < b0 || b1 < a0 || (a0 < a1 && b0 < b1 && (a1 === b0 || b1 === a0)));

/**
 * Three-way merge of token sequences. Without `weak` (line-level merges), disjoint edits to adjacent lines merge
 * independently while overlapping edits and insertions adjacent to an edited line go to `inner`. With `weak` (word-level
 * merges), a base token matched on both sides is an anchor only when `!weak(token)`, so edits separated only by spaces
 * still conflict.
 */
function mergeTokens(
  O: string[],
  A: string[],
  B: string[],
  weak?: (token: string) => boolean,
  inner?: (base: string[], ours: string[], theirs: string[]) => string | null,
): string | null {
  const ids = new Map<string, number>();
  const intern = (ts: string[]) => Int32Array.from(ts, (t) => ids.get(t) ?? (ids.set(t, ids.size), ids.size - 1));
  const o = intern(O);
  const a = intern(A);
  const b = intern(B);
  const ma = lcsMatch(o, a);
  const mb = lcsMatch(o, b);
  if (!ma || !mb) return null;

  if (!weak) {
    const ca = diffChunks(o.length, a.length, ma);
    const cb = diffChunks(o.length, b.length, mb);
    const out: string[] = [];
    let io = 0;
    let ia = 0;
    let ib = 0;
    let pa = 0;
    let pb = 0;
    while (pa < ca.length || pb < cb.length) {
      const nextA = ca[pa];
      const nextB = cb[pb];
      const pickA = !nextB || (!!nextA && (nextA.o0 < nextB.o0 || (nextA.o0 === nextB.o0 && nextA.o1 <= nextB.o1)));
      const seed = pickA ? nextA : nextB;
      const g0 = seed.o0;
      let g1 = seed.o1;
      const d = g0 - io;
      if (d > 0) out.push(O.slice(io, g0).join(''));
      io = g0;
      ia += d;
      ib += d;
      let lastA: DiffChunk | undefined;
      let lastB: DiffChunk | undefined;
      if (pickA) {
        lastA = nextA;
        pa++;
      } else {
        lastB = nextB;
        pb++;
      }
      for (;;) {
        let grew = false;
        while (pa < ca.length && spansInterfere(g0, g1, ca[pa].o0, ca[pa].o1)) {
          lastA = ca[pa++];
          if (lastA.o1 > g1) g1 = lastA.o1;
          grew = true;
        }
        while (pb < cb.length && spansInterfere(g0, g1, cb[pb].o0, cb[pb].o1)) {
          lastB = cb[pb++];
          if (lastB.o1 > g1) g1 = lastB.o1;
          grew = true;
        }
        if (!grew) break;
      }
      const ea = lastA ? lastA.s1 + (g1 - lastA.o1) : ia + (g1 - g0);
      const eb = lastB ? lastB.s1 + (g1 - lastB.o1) : ib + (g1 - g0);
      if (!lastA) out.push(B.slice(ib, eb).join(''));
      else if (!lastB || sliceEq(a, ia, ea, b, ib, eb)) out.push(A.slice(ia, ea).join(''));
      else {
        const both = inner?.(O.slice(g0, g1), A.slice(ia, ea), B.slice(ib, eb));
        if (both == null) return null;
        out.push(both);
      }
      io = g1;
      ia = ea;
      ib = eb;
    }
    if (io < o.length) out.push(O.slice(io).join(''));
    return out.join('');
  }

  const out: string[] = [];
  let io = 0;
  let ia = 0;
  let ib = 0;
  for (let i = 0; i <= o.length; i++) {
    const anchor = i < o.length && ma[i] >= 0 && mb[i] >= 0 && !weak(O[i]);
    if (!anchor && i < o.length) continue;
    const ea = anchor ? ma[i] : a.length;
    const eb = anchor ? mb[i] : b.length;
    if (sliceEq(a, ia, ea, o, io, i)) out.push(B.slice(ib, eb).join(''));
    else if (sliceEq(b, ib, eb, o, io, i) || sliceEq(a, ia, ea, b, ib, eb)) out.push(A.slice(ia, ea).join(''));
    else {
      const both = inner?.(O.slice(io, i), A.slice(ia, ea), B.slice(ib, eb));
      if (both == null) return null;
      out.push(both);
    }
    if (anchor) out.push(A[ea]);
    io = i + 1;
    ia = ea + 1;
    ib = eb + 1;
  }
  return out.join('');
}

// Scripts written without spaces split into single characters; a lookahead rather than a lookbehind, for iOS before 16.4.
const UNSPACED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}';
const WORDS = new RegExp(`\\r?\\n|\\r|[^\\S\\r\\n]+|[${UNSPACED}]|(?:(?![${UNSPACED}])\\S)+`, 'gu');
export const words = (s: string) => s.match(WORDS) ?? [];
const isSpace = (token: string) => /^\s/.test(token);

/**
 * Words of lines both sides changed. Whitespace never anchors, so two edits merge only with an unchanged word
 * between them: "I like cats" edited to "I love cats" and "I like dogs" must not quietly become "I love dogs".
 */
const mergeWords = (base: string[], ours: string[], theirs: string[]) =>
  mergeTokens(words(base.join('')), words(ours.join('')), words(theirs.join('')), isSpace);

/**
 * Lines both sides changed between the same two unchanged ones, merged by words. Where neither side removed any, as
 * when two devices add to the end of one daily note, both sides' new lines stay, theirs first; when one side's begin
 * or end with the other's, the longer stand for both.
 */
function mergeLines(base: string[], ours: string[], theirs: string[]): string | null {
  if (base.length) return mergeWords(base, ours, theirs);
  const within = (short: string[], long: string[]) =>
    short.length <= long.length && [0, long.length - short.length].some((at) => short.every((line, k) => line === long[at + k]));
  if (within(ours, theirs)) return theirs.join('');
  if (within(theirs, ours)) return ours.join('');
  return theirs.join('') + ours.join('');
}

const lines = (s: string) => (s ? splitLines(s) : []);
/** The last line has no line break. */
const unended = (s: string) => s !== '' && !s.endsWith('\n');

/** The break of the last line that has one, in the first of `texts` with any. */
function lineBreak(...texts: string[]): string {
  for (const s of texts) {
    const at = s.lastIndexOf('\n');
    if (at >= 0) return s[at - 1] === '\r' ? '\r\n' : '\n';
  }
  return '\n';
}

/**
 * Three-way merge by lines; a line both sides changed is merged by words, and lines both added at one place are all
 * kept (`mergeLines`). Returns null when both sides changed the same words differently.
 */
export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  // A last line with no break is the same line once a side adds text after it, so each text is merged with a break
  // there, and whether the result ends without one is merged apart.
  const eol = lineBreak(theirs, ours, base);
  const closed = (s: string) => lines(unended(s) ? s + eol : s);
  const merged = mergeTokens(closed(base), closed(ours), closed(theirs), undefined, mergeLines);
  if (merged === null) return null;
  const cut = merged.replace(/\r?\n$/, '');
  // A blank last line keeps its break, without which it would be gone.
  if (!cut || cut.endsWith('\n')) return merged;
  return (unended(ours) === unended(base) ? unended(theirs) : unended(ours)) ? cut : merged;
}

/**
 * `merge3` where lines both sides added at one place conflict, for properties, a canvas's labels and the plugins and
 * themes in the settings folder: there they may be two values for one key or label, text put above the properties
 * block, or two versions of someone else's code.
 */
export function mergeStrict(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  return mergeTokens(splitLines(base), splitLines(ours), splitLines(theirs), undefined, mergeWords);
}

/**
 * Three-way merge by whole lines, where anything both sides changed at one place conflicts: for a base, whose YAML
 * holds settings, so two edits to one line or one spot are two values for the same thing.
 */
export function mergeByLines(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  return mergeTokens(splitLines(base), splitLines(ours), splitLines(theirs));
}

/** A note's properties block, cut so that `open + props + close + body` is the whole text. */
export interface Front {
  open: string;
  props: string;
  close: string;
  body: string;
}

/** The properties block at the top of a note: from a first line of `---` (optionally after a UTF-8 BOM) to the next such line. */
export function frontmatter(text: string): Front | undefined {
  const lines = splitLines(text);
  if (!/^\uFEFF?---\r?\n$/.test(lines[0])) return undefined;
  const end = lines.findIndex((l, i) => i > 0 && /^---\r?\n?$/.test(l));
  if (end < 0) return undefined;
  return { open: lines[0], props: lines.slice(1, end).join(''), close: lines[end], body: lines.slice(end + 1).join('') };
}

// A key is quoted or plain, at column 0, and followed by `:` and a space or the end of the line.
export const KEY = /^(?:"((?:[^"\\\r\n]|\\.)+)"|'((?:[^'\r\n]|'')+)'|([^\s"'#\-[\]{}&*!|>%@`,?:][^\r\n:]*))[ \t]*:(?=[ \t\r\n]|$)/;
// What belongs to the key above it: indented lines, `- item` lines, comments and blank lines.
const CONTINUES = /^(?:[ \t#\r\n]|-(?:[ \t\r\n]|$))/;

/** The top-level entries of a properties block by key, each with its lines; '' holds what precedes the first key. Undefined when a line fits nowhere or a key repeats. */
export function entries(props: string): Map<string, string> | undefined {
  const out = new Map<string, string>();
  let key = '';
  let text = '';
  for (const line of props ? splitLines(props) : []) {
    if (CONTINUES.test(line)) {
      text += line;
      continue;
    }
    const m = KEY.exec(line);
    if (!m) return undefined;
    if (text) out.set(key, text);
    key = m[1] ?? m[2] ?? m[3].trimEnd();
    if (out.has(key)) return undefined;
    text = line;
  }
  if (text) out.set(key, text);
  return out;
}

interface SimpleList {
  items: string[];
  /** The entry holding `items`, in its own style or else as a block: whichever reads back as exactly these items. Undefined when neither does. */
  render: (items: string[]) => string | undefined;
}

/** True when `text` is a simple list of exactly `items`. */
function readsAs(text: string, items: string[]): boolean {
  const read = simpleList(text)?.items;
  return !!read && read.length === items.length && read.every((x, i) => x === items[i]);
}

const QUOTED_SCALAR = /^(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\r\n]|'')*')$/;

/** An entry that is only a list of plain or quoted scalar values, inline (`[a, b]`) or one `- a` line each, and how to write another in its style. Trailing blank lines are preserved. */
function simpleList(entry: string): SimpleList | undefined {
  const all = splitLines(entry);
  let tail = '';
  const lines = [...all];
  while (lines.length > 1 && /^[ \t]*\r?\n?$/.test(lines[lines.length - 1])) tail = lines.pop()! + tail;
  const head = KEY.exec(lines[0])?.[0];
  if (head === undefined) return undefined;
  const rest = lines[0].slice(head.length).replace(/\r?\n$/, '');
  const eol = /\r?\n$/.exec(lines[0])?.[0] ?? '';
  const block = (xs: string[], first: string, indent: string) => first + xs.map((x) => `${indent}- ${x}${eol}`).join('') + tail;
  const inline = lines.length === 1 ? /^([ \t]*)\[([^[\]'"{}#:]*)\][ \t]*$/.exec(rest) : null;
  if (inline) {
    const items = inline[2].split(',').map((x) => x.trim()).filter(Boolean);
    // A comma, bracket, `#` or quote in an item changes what an inline list means.
    return { items, render: (xs) => [`${head}${inline[1]}[${xs.join(', ')}]${eol}${tail}`, block(xs, head + eol, '  ')].find((text) => readsAs(text, xs)) };
  }
  if (rest.trim()) return undefined;
  let indent: string | undefined;
  const items: string[] = [];
  for (const line of lines.slice(1)) {
    const m = /^([ \t]*)-[ \t]+([^\s[{|>&*!%@#][^\r\n]*?)[ \t]*\r?\n$/.exec(line);
    if (!m || (!QUOTED_SCALAR.test(m[2]) && /:([ \t]|$)/.test(m[2])) || (indent ??= m[1]) !== m[1]) return undefined;
    items.push(m[2]);
  }
  return {
    items,
    render: (xs) => {
      const text = block(xs, lines[0], indent ?? '  ');
      return readsAs(text, xs) ? text : undefined;
    },
  };
}

/** A single-line null/empty or plain-scalar base entry promoted to a list on both sides (e.g. `tags: null` or `tags: work`). */
function simpleListBase(entry: string): { items: string[] } | undefined {
  const list = simpleList(entry);
  if (list) return list;
  const lines = splitLines(entry);
  while (lines.length > 1 && /^[ \t]*\r?\n?$/.test(lines[lines.length - 1])) lines.pop();
  if (lines.length !== 1) return undefined;
  const head = KEY.exec(lines[0])?.[0];
  if (head === undefined) return undefined;
  const val = lines[0].slice(head.length).trim();
  if (!val || val === 'null' || val === '~' || val === '""' || val === "''") return { items: [] };
  if (/^[|>&*!%@[{]/.test(val) || /#/.test(val) || (!QUOTED_SCALAR.test(val) && /:([ \t]|$)/.test(val))) return undefined;
  return { items: [val] };
}

/** One entry's three versions, undefined being absent: null when both sides changed it in a way that cannot be combined. */
function mergeEntry(base: string | undefined, ours: string | undefined, theirs: string | undefined): string | undefined | null {
  if (ours === theirs || base === ours) return theirs;
  if (base === theirs) return ours;
  // Deleted on one side and edited on the other: the edit stays, as with files.
  if (ours === undefined || theirs === undefined) return ours ?? theirs;
  const o = simpleList(ours);
  const t = simpleList(theirs);
  const b = o && t ? (base === undefined ? { items: [] as string[] } : simpleListBase(base)) : undefined;
  if (o && t && b) {
    // Lists of plain values are sets, as in settings: keep both sides' additions and removals.
    const items = t.items.filter((x) => o.items.includes(x) || !b.items.includes(x));
    for (const x of o.items) if (!items.includes(x) && !b.items.includes(x)) items.push(x);
    const text = t.render(items);
    if (text !== undefined) return text;
  }
  return mergeStrict(base ?? '', ours, theirs);
}

function mergeProperties(base: string, ours: string, theirs: string): string | null {
  const b = entries(base);
  const o = entries(ours);
  const t = entries(theirs);
  if (!b || !o || !t) return mergeStrict(base, ours, theirs);
  let out = '';
  // Theirs' keys in their order, then what only ours added; what precedes the first key stays first.
  for (const key of new Set(['', ...t.keys(), ...o.keys()])) {
    const merged = mergeEntry(b.get(key), o.get(key), t.get(key));
    if (merged === null) return null;
    out += merged ?? '';
  }
  return out;
}

const CONTENT_WORD = new RegExp(`[${UNSPACED}]|\\p{L}[\\p{L}\\p{N}]+`, 'gu');

const DATAVIEW_KEY = /^([^\s:#\-[\]{}][^\r\n:]*?)[ \t]*::(?=[ \t\r\n]|$)/;

/** Significant lowercase words (and individual CJK/Thai chars) of a line with markdown list/task/heading markers stripped. */
function contentWords(line: string): { stripped: string; key: string; words: string[] } {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^(?:[-*+]|\d+\.)[ \t]+(?:\[[^\]]\][ \t]+)?|^#+[ \t]+/, '').trim();
  const key = (KEY.exec(trimmed)?.[0] ?? DATAVIEW_KEY.exec(stripped)?.[0] ?? '').toLowerCase();
  const lower = stripped.toLowerCase();
  const ws = lower.match(CONTENT_WORD) ?? [];
  return { stripped: lower, key, words: ws };
}

function linesLookRelated(aLines: string[], bLines: string[]): boolean {
  const aInfo = aLines.map(contentWords).filter((x) => x.stripped);
  const bInfo = bLines.map(contentWords).filter((x) => x.stripped);
  for (const a of aInfo) {
    const aSet = new Set(a.words);
    for (const b of bInfo) {
      if (a.stripped === b.stripped) return true;
      if (a.key && a.key === b.key) return true;
      // Non-blank lines without alphabetic/CJK words (e.g. numeric values like 72.5 vs 73.0, or single-char tasks): conflict safely.
      if (aSet.size === 0 && b.words.length === 0) return true;
      const bSet = new Set(b.words);
      let shared = 0;
      for (const w of bSet) if (aSet.has(w)) shared++;
      const minLen = Math.min(aSet.size, bSet.size);
      if (shared >= 2 || (minLen > 0 && shared * 2 >= minLen)) return true;
    }
  }
  return false;
}

/**
 * Two versions of a note made apart, with no common version (as when a daily note is created on two devices from the
 * same template):
 * 1. If one holds all of the other in order (a line may only have been carried on), that fuller version stands.
 * 2. If both share a substantive template (>= 2 non-blank, non-delimiter lines, identical frontmatter when present) and
 *    only inserted unrelated lines into separate sections (all hunks one-sided, no reordered/moved-and-edited lines),
 *    both sides' insertions are kept.
 * 3. If both share an identical prefix of >= 2 non-blank, non-delimiter lines and only appended clearly unrelated
 *    entries at the very end (never a modified task/line like `[x]` vs `[ ]`), both appends are kept, theirs first.
 * Otherwise null.
 */
export function mergeAdded(ours: string, theirs: string, splice = true): string | null {
  const content = (line: string) => line.replace(/\s+$/, '');
  const holds = (big: string[], small: string[]) => {
    let i = 0;
    // The earliest place for each line is never worse than a later one, so a single pass decides.
    for (const line of big) if (i < small.length && content(line).startsWith(content(small[i]))) i++;
    return i === small.length;
  };
  const [o, t] = [splitLines(ours), splitLines(theirs)];
  if (holds(t, o)) return theirs;
  if (holds(o, t)) return ours;
  if (!splice) return null;

  // Never splice divergent frontmatter blocks without a common ancestor.
  const fo = frontmatter(ours);
  const ft = frontmatter(theirs);
  if ((fo || ft) && (!fo || !ft || fo.props !== ft.props)) return null;

  const regions = lineDiff(ours, theirs);
  if (!regions) return null;
  let sameContent = 0;
  for (const r of regions) {
    if (r.kind !== 'same') continue;
    for (const l of r.lines) {
      const tr = l.trim();
      if (tr && tr !== '---') sameContent++;
    }
  }
  if (sameContent < 2) return null;

  const changes = regions.filter((r): r is ChangedLines => r.kind === 'change');
  if (changes.every((r) => r.a.length === 0 || r.b.length === 0)) {
    // Disjoint insertions into separate sections of the shared template; reject reordered or moved+reticked lines.
    const aOnly = new Set<string>();
    const bOnly = new Set<string>();
    const aStripped = new Set<string>();
    const bStripped = new Set<string>();
    for (const r of changes) {
      for (const l of r.a) {
        if (!l.trim()) continue;
        aOnly.add(content(l));
        const s = contentWords(l).stripped;
        if (s) aStripped.add(s);
      }
      for (const l of r.b) {
        if (!l.trim()) continue;
        bOnly.add(content(l));
        const s = contentWords(l).stripped;
        if (s) bStripped.add(s);
      }
    }
    for (const l of aOnly) if (bOnly.has(l)) return null;
    for (const s of aStripped) if (bStripped.has(s)) return null;
    const eol = lineBreak(theirs, ours);
    const out: string[] = [];
    for (const r of regions) {
      const part = r.kind === 'same' ? r.lines.join('') : (r.a.length ? r.a : r.b).join('');
      if (out.length && part && !out[out.length - 1].endsWith('\n')) out.push(eol);
      out.push(part);
    }
    return out.join('');
  }

  // Identical shared template prefix + independent tail appends at the end.
  if (regions.length === 2 && regions[0].kind === 'same' && regions[1].kind === 'change') {
    const tail = regions[1];
    if (!linesLookRelated(tail.a, tail.b)) {
      const eol = lineBreak(theirs, ours);
      const pre = regions[0].lines.join('');
      const tb = tail.b.join('');
      const ta = tail.a.join('');
      const sep1 = pre && tb && !pre.endsWith('\n') ? eol : '';
      const sep2 = tb && ta && !tb.endsWith('\n') ? eol : '';
      return pre + sep1 + tb + sep2 + ta;
    }
  }
  return null;
}

/**
 * Two canvases created independently with no common version: if one is empty, the other stands; if both hold cards or
 * edges, null (cards created at the default origin would overlap).
 */
export function mergeAddedCanvas(ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  const o = parseCanvas(ours);
  const t = parseCanvas(theirs);
  if (!o || !t) return null;
  const isEmpty = (c: Canvas) => !c.nodes.length && !c.edges.length && !Object.keys(c.other).length;
  if (isEmpty(o)) return theirs;
  if (isEmpty(t)) return ours;
  return null;
}

/**
 * Three-way merge of a note: the properties block key by key, the text below it as `merge3`. A side with no
 * properties block still merges the body with `merge3` when the properties addition or removal does not interfere with
 * the top of the note; otherwise falls back to `mergeStrict`.
 */
export function mergeNote(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  const o = frontmatter(ours);
  const t = frontmatter(theirs);
  if (!o || !t) {
    if (o || t) {
      const b = frontmatter(base);
      const fm = (o ?? t)!;
      const plain = o ? theirs : ours;
      if (!b) {
        // One side added frontmatter to a note that had none: merge the body with `merge3` when the other side did not
        // prepend lines above the start of `base` (which would conflict with putting properties at line 1).
        if (base && splitLines(plain)[0] === splitLines(base)[0]) {
          const body = merge3(base, o ? fm.body : plain, o ? plain : fm.body);
          if (body === null) return null;
          const close = body && !fm.close.endsWith('\n') ? fm.close + (/\r?\n$/.exec(fm.open)?.[0] ?? '\n') : fm.close;
          return fm.open + fm.props + close + body;
        }
      } else if (fm.props === b.props && (!b.body || splitLines(plain)[0] === splitLines(b.body)[0]) && !plain.includes(b.open + b.props + b.close)) {
        // One side removed an unchanged properties block without prepending above it: keep the removal and merge the body with `merge3`.
        return merge3(b.body, o ? o.body : plain, t ? t.body : plain);
      }
      return mergeStrict(base, ours, theirs);
    }
    return merge3(base, ours, theirs);
  }
  const b = frontmatter(base) ?? { props: '', body: base };
  const props = mergeProperties(b.props, o.props, t.props);
  const body = merge3(b.body, o.body, t.body);
  if (props === null || body === null) return null;
  // Theirs may end right after its closing line, and text below it needs a line of its own.
  const close = body && !t.close.endsWith('\n') ? t.close + (/\r?\n$/.exec(o.close)?.[0] ?? '\n') : t.close;
  return t.open + props + close + body;
}

/** Lines both texts share; `aStart`/`bStart` are where they begin in each, counting lines from 0. */
export interface SameLines {
  kind: 'same';
  lines: string[];
  aStart: number;
  bStart: number;
}

/** Where the first text has the lines `a` the second has `b`; one of them may be empty. */
export interface ChangedLines {
  kind: 'change';
  a: string[];
  b: string[];
  aStart: number;
  bStart: number;
}

export type DiffRegion = SameLines | ChangedLines;

/**
 * Line diff from `a` to `b` in reading order, shared runs and changes alternating. Lines keep their endings, so one
 * side's lines joined give that text back byte for byte. Null when the texts differ too much, as for `merge3`.
 */
export function lineDiff(a: string, b: string): DiffRegion[] | null {
  const ids = new Map<string, number>();
  const intern = (ls: string[]) => Int32Array.from(ls, (l) => ids.get(l) ?? (ids.set(l, ids.size), ids.size - 1));
  const A = lines(a);
  const B = lines(b);
  const match = lcsMatch(intern(A), intern(B));
  if (!match) return null;
  const out: DiffRegion[] = [];
  let i = 0;
  let j = 0;
  while (i < A.length || j < B.length) {
    const i0 = i;
    const j0 = j;
    while (i < A.length && match[i] === j) {
      i++;
      j++;
    }
    if (i > i0) out.push({ kind: 'same', lines: A.slice(i0, i), aStart: i0, bStart: j0 });
    const i1 = i;
    const j1 = j;
    while (i < A.length && match[i] < 0) i++;
    j = i < A.length ? match[i] : B.length;
    if (i > i1 || j > j1) out.push({ kind: 'change', a: A.slice(i1, i), b: B.slice(j1, j), aStart: i1, bStart: j1 });
  }
  return out;
}

/** Lines removed from `a` and added in `b`, over how many changes. */
export function diffCounts(regions: DiffRegion[]): { changes: number; removed: number; added: number } {
  const out = { changes: 0, removed: 0, added: 0 };
  for (const r of regions) {
    if (r.kind === 'same') continue;
    out.changes++;
    out.removed += r.a.length;
    out.added += r.b.length;
  }
  return out;
}

/** A change with up to `context` shared lines either side of it, for showing it on its own. */
export interface Hunk {
  change: ChangedLines;
  before: string[];
  after: string[];
}

export function hunks(regions: DiffRegion[], context: number): Hunk[] {
  const out: Hunk[] = [];
  regions.forEach((r, i) => {
    if (r.kind === 'same') return;
    const prev = regions[i - 1];
    const next = regions[i + 1];
    out.push({
      change: r,
      before: prev?.kind === 'same' ? prev.lines.slice(Math.max(0, prev.lines.length - context)) : [],
      after: next?.kind === 'same' ? next.lines.slice(0, context) : [],
    });
  });
  return out;
}

/** A piece of a changed line; `changed` when the line it is compared with does not have it there. */
export interface Piece {
  text: string;
  changed: boolean;
}

/** Two lines longer than this together are not compared word by word: a screen asks for it while it draws a row. */
const MAX_WORDS_CHARS = 20_000;
const MAX_WORDS = 6000;
/** How much of the shorter line both must have for the words that differ to say more than the two lines shown whole. */
const ALIKE = 0.4;
/** Words looked at in all when every line of a change is held against every other, at most. */
const MAX_PAIRING = 1_000_000;

/** The words of a line and how often it has each, with the characters they make up, spaces left out. */
interface Bag {
  counts: Map<string, number>;
  size: number;
}

function bagOf(tokens: string[]): Bag {
  const counts = new Map<string, number>();
  let size = 0;
  for (const t of tokens) {
    if (isSpace(t)) continue;
    counts.set(t, (counts.get(t) ?? 0) + 1);
    size += t.length;
  }
  return { counts, size };
}

/** Characters of the words both have, wherever they are. */
function inCommon(x: Bag, y: Bag): number {
  const [few, many] = x.counts.size <= y.counts.size ? [x, y] : [y, x];
  let out = 0;
  for (const [t, n] of few.counts) out += Math.min(n, many.counts.get(t) ?? 0) * t.length;
  return out;
}

const alike = (shared: number, x: Bag, y: Bag) => shared > 0 && shared >= ALIKE * Math.min(x.size, y.size);

/** Tokens joined into pieces; a space between two changed words counts as changed, so they read as one run. */
function pieces(tokens: string[], changed: (i: number) => boolean): Piece[] {
  const out: Piece[] = [];
  tokens.forEach((text, i) => {
    const marked = changed(i) || (isSpace(text) && i > 0 && i < tokens.length - 1 && changed(i - 1) && changed(i + 1));
    const last = out[out.length - 1];
    if (last?.changed === marked) last.text += text;
    else out.push({ text, changed: marked });
  });
  return out;
}

/**
 * A removed and an added line cut into what both have and what only one has; each side's pieces joined give its line
 * back. Undefined when the two share too little for that to help, or are too long to compare quickly.
 */
export function changedWords(removed: string, added: string): { removed: Piece[]; added: Piece[] } | undefined {
  if (removed.length + added.length > MAX_WORDS_CHARS) return undefined;
  const x = words(removed);
  const y = words(added);
  if (x.length + y.length > MAX_WORDS) return undefined;
  const [bx, by] = [bagOf(x), bagOf(y)];
  if (!alike(inCommon(bx, by), bx, by)) return undefined;
  const ids = new Map<string, number>();
  const intern = (ts: string[]) => Int32Array.from(ts, (t) => ids.get(t) ?? (ids.set(t, ids.size), ids.size - 1));
  const match = lcsMatch(intern(x), intern(y));
  if (!match) return undefined;
  const kept = new Uint8Array(y.length);
  let shared = 0;
  match.forEach((j, i) => {
    if (j < 0) return;
    kept[j] = 1;
    if (!isSpace(x[i])) shared += x[i].length;
  });
  if (!alike(shared, bx, by)) return undefined;
  return { removed: pieces(x, (i) => match[i] < 0), added: pieces(y, (j) => !kept[j]) };
}

/**
 * For each of a change's removed lines the index of the added line to compare it with, or -1: in order when there are
 * as many of each, otherwise the pairs, still in order, that have the most in common. Lines too unlike or too long for
 * `changedWords` stay without a partner, and so do all of a change too large to try its lines against each other.
 */
export function pairLines(removed: string[], added: string[]): number[] {
  const out = removed.map(() => -1);
  const bag = (l: string) => bagOf(l.length > MAX_WORDS_CHARS ? [] : words(l));
  if (removed.length === added.length) {
    return out.map((_, i) => {
      const [x, y] = [bag(removed[i]), bag(added[i])];
      return alike(inCommon(x, y), x, y) ? i : -1;
    });
  }
  const n = removed.length;
  const m = added.length;
  if (!n || !m || n * m > MAX_PAIRING) return out;
  const xs = removed.map(bag);
  const ys = added.map(bag);
  const total = (bags: Bag[]) => bags.reduce((sum, b) => sum + b.counts.size, 0);
  if (n * total(ys) + m * total(xs) > MAX_PAIRING) return out;

  // `best[i, j]`: the most that lines from `i` and `j` on can have in common, pairing them in order.
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  const like = new Float64Array(n * m);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const shared = inCommon(xs[i], ys[j]);
      const l = alike(shared, xs[i], ys[j]) ? (2 * shared) / (xs[i].size + ys[j].size) : 0;
      like[i * m + j] = l;
      best[i * width + j] = Math.max(l + best[(i + 1) * width + j + 1], best[(i + 1) * width + j], best[i * width + j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m; ) {
    const here = best[i * width + j];
    const l = like[i * m + j];
    if (l && l + best[(i + 1) * width + j + 1] === here) out[i++] = j++;
    else if (best[(i + 1) * width + j] === here) i++;
    else j++;
  }
  return out;
}

/** At one change: `a`'s lines (mine), `b`'s (theirs), or `a`'s followed by `b`'s (both). */
export type Choice = 'mine' | 'theirs' | 'both';

/** The text `regions` make with `choices[k]` taken at the k-th change. All 'mine' gives `a` back exactly, all 'theirs' `b`. */
export function applyChoices(regions: DiffRegion[], choices: readonly Choice[]): string {
  const { changes } = diffCounts(regions);
  if (choices.length !== changes) throw new Error(`${choices.length} choices for ${changes} changes`);
  const ending = () => (regions.flatMap((r) => (r.kind === 'same' ? r.lines : [...r.a, ...r.b])).find((l) => l.endsWith('\n'))?.endsWith('\r\n') ? '\r\n' : '\n');
  const out: string[] = [];
  let k = 0;
  for (const r of regions) {
    if (r.kind === 'same') {
      out.push(...r.lines);
      continue;
    }
    const a = r.a.join('');
    const b = r.b.join('');
    const c = choices[k++];
    if (c === 'mine') out.push(a);
    else if (c === 'theirs') out.push(b);
    // Only a text's last line can lack an ending; without one, `a`'s last line would run into `b`'s first.
    else out.push(a, a && b && !a.endsWith('\n') ? ending() : '', b);
  }
  return out.join('');
}

const isObject =(v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isList = (v: unknown): v is (string | number | boolean | null)[] => Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object');
/** Own keys only, so a key named `__proto__` or `constructor` reads as plain data. */
const get = (o: Record<string, unknown>, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

/** Stable identity for an object inside a JSON settings array (Obsidian bookmarks, or objects with a unique string `id`). */
function jsonItemKey(v: unknown): string | undefined {
  if (!isObject(v)) return undefined;
  const id = get(v, 'id');
  if (typeof id === 'string' && id) return `id:${id}`;
  const type = get(v, 'type');
  if (typeof type === 'string' && type) {
    const path = get(v, 'path');
    const title = get(v, 'title');
    const query = get(v, 'query');
    const url = get(v, 'url');
    const subpath = get(v, 'subpath');
    if (typeof path === 'string' || typeof title === 'string' || typeof query === 'string' || typeof url === 'string') {
      const s = (x: unknown) => (typeof x === 'string' ? x : '');
      return `bm:${JSON.stringify([type, s(path), s(subpath), s(title), s(query), s(url)])}`;
    }
  }
  return undefined;
}

/** Maps an array of keyed objects by their unique key, or undefined when any item lacks one or keys repeat. */
function keyedItems(xs: unknown[]): Map<string, Record<string, unknown>> | undefined {
  const out = new Map<string, Record<string, unknown>>();
  for (const x of xs) {
    const k = jsonItemKey(x);
    if (!k || out.has(k)) return undefined;
    out.set(k, x as Record<string, unknown>);
  }
  return out;
}

/** `undefined` is an absent key. A value both sides changed differently goes to `theirs`. */
function mergeValue(base: unknown, ours: unknown, theirs: unknown): unknown {
  if (equal(ours, theirs) || equal(base, ours)) return theirs;
  if (equal(base, theirs)) return ours;
  if (isObject(ours) && isObject(theirs)) {
    const b = isObject(base) ? base : {};
    const out = Object.create(null) as Record<string, unknown>;
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
      const v = mergeValue(get(b, k), get(ours, k), get(theirs, k));
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  // Lists of plain values (enabled plugins, snippets) are sets: keep both sides' additions and removals.
  if (isList(ours) && isList(theirs) && (base === undefined || isList(base))) {
    const b = base ?? [];
    const out = theirs.filter((x) => ours.includes(x) || !b.includes(x));
    for (const x of ours) if (!out.includes(x) && !b.includes(x)) out.push(x);
    return out;
  }
  // Keyed object arrays (Obsidian bookmarks, id-keyed plugin items): 3-way merge by key, recursing into nested items.
  if (Array.isArray(ours) && Array.isArray(theirs) && (base === undefined || Array.isArray(base))) {
    const o = keyedItems(ours);
    const t = keyedItems(theirs);
    const b = base === undefined ? new Map<string, Record<string, unknown>>() : keyedItems(base);
    if (o && t && b) {
      const out: unknown[] = [];
      for (const k of new Set([...t.keys(), ...o.keys()])) {
        const bv = b.get(k);
        const ov = o.get(k);
        const tv = t.get(k);
        let v: unknown;
        if (equal(ov, tv) || equal(bv, ov)) v = tv;
        else if (equal(bv, tv)) v = ov;
        else if (!ov || !tv) v = ov ?? tv;
        else v = mergeValue(bv, ov, tv);
        if (v !== undefined) out.push(v);
      }
      return out;
    }
  }
  return theirs;
}

/**
 * Three-way merge of a JSON settings file, key by key. `base` is the last version both sides had, if known.
 * Returns null when either side is not valid JSON.
 */
export function mergeJson(base: string | undefined, ours: string, theirs: string): string | null {
  let o: unknown;
  let t: unknown;
  try {
    o = JSON.parse(ours);
    t = JSON.parse(theirs);
  } catch {
    return null;
  }
  let b: unknown;
  try {
    b = base === undefined ? undefined : JSON.parse(base);
  } catch {
    b = undefined;
  }
  const merged = mergeValue(b, o, t);
  if (equal(merged, t)) return theirs;
  if (equal(merged, o)) return ours;
  // Obsidian writes its settings with two-space indentation.
  return JSON.stringify(merged, null, 2);
}

type Item = Record<string, unknown>;

interface Canvas {
  nodes: Item[];
  edges: Item[];
  other: Item;
}

/** A canvas: an object whose `nodes` and `edges` (empty when missing) hold objects with unique string ids. */
function parseCanvas(text: string): Canvas | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(v)) return undefined;
  const { nodes = [], edges = [], ...other } = v;
  const items = (xs: unknown): xs is Item[] =>
    Array.isArray(xs) && xs.every(isObject) && xs.every((x) => typeof x.id === 'string') && new Set(xs.map((x) => x.id)).size === xs.length;
  return items(nodes) && items(edges) ? { nodes, edges, other } : undefined;
}

/** A node or edge on both sides: key by key, a text by `mergeStrict`, and for any other key both changed, theirs. Null when a text cannot be merged. */
function mergeItem(base: Item | undefined, ours: Item, theirs: Item): Item | null {
  const out = Object.create(null) as Item;
  for (const k of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
    const b = base && get(base, k);
    const o = get(ours, k);
    const t = get(theirs, k);
    let v = t;
    if (equal(b, t)) v = o;
    else if (!equal(b, o) && !equal(o, t) && (k === 'text' || k === 'label') && typeof o === 'string' && typeof t === 'string') {
      // A card's text is written like a note; a label is one value.
      const text = (k === 'text' ? merge3 : mergeStrict)(typeof b === 'string' ? b : '', o, t);
      if (text === null) return null;
      v = text;
    } else if (!equal(b, o) && !equal(o, t) && isObject(o) && isObject(t)) {
      v = mergeValue(b, o, t);
    }
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Nodes or edges by id: theirs' order, then what only ours has. One side deleting what the other edited keeps the edit. */
function mergeById(base: Item[], ours: Item[], theirs: Item[]): Item[] | null {
  const byId = (xs: Item[]) => new Map(xs.map((x) => [x.id as string, x]));
  const [b, o, t] = [base, ours, theirs].map(byId);
  const out: Item[] = [];
  for (const id of new Set([...t.keys(), ...o.keys()])) {
    const [bv, ov, tv] = [b.get(id), o.get(id), t.get(id)];
    let v: Item | null | undefined;
    if (equal(ov, tv) || equal(bv, ov)) v = tv;
    else if (equal(bv, tv)) v = ov;
    else if (!ov || !tv) v = ov ?? tv;
    else v = mergeItem(bv, ov, tv);
    if (v === null) return null;
    if (v) out.push(v);
  }
  return out;
}

/**
 * Three-way merge of a canvas: its nodes and edges by id, so a node moved on one device and reworded on another
 * keeps both. Returns null when either side is not a canvas or a text cannot be merged.
 */
export function mergeCanvas(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  const o = parseCanvas(ours);
  const t = parseCanvas(theirs);
  if (!o || !t) return null;
  const b = parseCanvas(base) ?? { nodes: [], edges: [], other: {} };
  const nodes = mergeById(b.nodes, o.nodes, t.nodes);
  const edges = mergeById(b.edges, o.edges, t.edges);
  if (!nodes || !edges) return null;
  const ids = new Set(nodes.map((n) => n.id));
  const merged: Canvas = {
    nodes,
    // An edge whose node one device deleted would point at nothing.
    edges: edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode)),
    other: mergeValue(b.other, o.other, t.other) as Item,
  };
  const same = (c: Canvas) => equal(merged.nodes, c.nodes) && equal(merged.edges, c.edges) && equal(merged.other, c.other);
  if (same(t)) return theirs;
  if (same(o)) return ours;
  // Obsidian's layout: tabs, and one node or edge to a line.
  const list = (key: string, xs: Item[]) => (xs.length ? `\t"${key}":[\n${xs.map((x) => `\t\t${JSON.stringify(x)}`).join(',\n')}\n\t]` : `\t"${key}":[]`);
  const rest = Object.entries(merged.other).map(([k, v]) => `\t${JSON.stringify(k)}:${JSON.stringify(v)}`);
  return `{\n${[list('nodes', nodes), list('edges', merged.edges), ...rest].join(',\n')}\n}`;
}

/** The three-way merge a file of `path`'s kind takes: a canvas by cards, a note by properties and text, a base by whole lines. */
export function mergeFor(path: string): typeof merge3 {
  const kind = ext(path);
  return kind === 'canvas' ? mergeCanvas : kind === 'md' || kind === 'markdown' ? mergeNote : kind === 'base' ? mergeByLines : merge3;
}
