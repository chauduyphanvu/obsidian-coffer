import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyChoices, diffCounts, hunks, lineDiff, type Choice, type DiffRegion } from '../src/core/merge.ts';
import { conflictCopyName, fileName } from '../src/core/paths.ts';
import { timeLabel } from '../src/plugin/restore.ts';
import {
  Choices, MAX_UNDO_BYTES, Round, conflictWords, foldSide, isTextBox, markedLines, settle, startingAt, undoSettled, undoneText, unfoldLabel, waitingCopies,
  type How, type Pair, type SettleFiles,
} from '../src/plugin/settle.ts';
import { MAX_COMPARE_BYTES, compareConflict, resultProblems, unchangedSince, withConflicts, type Snapshot } from '../src/plugin/status.ts';
import { rng } from '../src/testing/netsim.ts';

const encode = (s: string) => new TextEncoder().encode(s);
const snap = (content: string | Uint8Array, mtime = 1): Snapshot => {
  const data = typeof content === 'string' ? encode(content) : content;
  return { size: data.length, mtime, data };
};
const countChanges = (rs: DiffRegion[]) => diffCounts(rs).changes;
const every = (rs: DiffRegion[], c: Choice) => applyChoices(rs, Array(countChanges(rs)).fill(c));
const sameBytes = (x: string, y: string) => Buffer.from(encode(x)).equals(Buffer.from(encode(y)));

/** Length of a longest common subsequence of lines, by the textbook table. */
function lcsLength(a: string[], b: string[]): number {
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) t[i][j] = a[i - 1] === b[j - 1] ? t[i - 1][j - 1] + 1 : Math.max(t[i - 1][j], t[i][j - 1]);
  return t[a.length][b.length];
}

test('lineDiff: shared runs and changes alternate in reading order, with where each starts', () => {
  const rs = lineDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n')!;
  assert.deepEqual(rs, [
    { kind: 'same', lines: ['a\n'], aStart: 0, bStart: 0 },
    { kind: 'change', a: ['b\n'], b: ['B\n'], aStart: 1, bStart: 1 },
    { kind: 'same', lines: ['c\n', 'd\n'], aStart: 2, bStart: 2 },
    { kind: 'change', a: [], b: ['e\n'], aStart: 4, bStart: 4 },
  ]);
  assert.deepEqual(diffCounts(rs), { changes: 2, removed: 1, added: 2 });
  assert.equal(applyChoices(rs, ['theirs', 'mine']), 'a\nB\nc\nd\n');
  assert.equal(applyChoices(rs, ['both', 'theirs']), 'a\nb\nB\nc\nd\ne\n');
  assert.throws(() => applyChoices(rs, ['mine']), /1 choices for 2 changes/);
});

test('lineDiff: identical texts, empty texts and an empty side', () => {
  const same = lineDiff('x\ny\n', 'x\ny\n')!;
  assert.deepEqual(same, [{ kind: 'same', lines: ['x\n', 'y\n'], aStart: 0, bStart: 0 }]);
  assert.deepEqual(diffCounts(same), { changes: 0, removed: 0, added: 0 });
  assert.deepEqual(hunks(same, 3), []);
  assert.equal(applyChoices(same, []), 'x\ny\n');

  assert.deepEqual(lineDiff('', ''), []);
  assert.equal(applyChoices([], []), '');

  const added = lineDiff('', 'a\nb\n')!;
  assert.deepEqual(added, [{ kind: 'change', a: [], b: ['a\n', 'b\n'], aStart: 0, bStart: 0 }]);
  assert.equal(every(added, 'mine'), '');
  assert.equal(every(added, 'theirs'), 'a\nb\n');
  const removed = lineDiff('a\nb\n', '')!;
  assert.deepEqual(diffCounts(removed), { changes: 1, removed: 2, added: 0 });
  assert.equal(every(removed, 'both'), 'a\nb\n');
});

test('lineDiff: Windows line endings are kept, and a change of ending alone is a change', () => {
  const rs = lineDiff('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n')!;
  assert.deepEqual(rs[1], { kind: 'change', a: ['b\r\n'], b: ['B\r\n'], aStart: 1, bStart: 1 });
  assert.equal(applyChoices(rs, ['both']), 'a\r\nb\r\nB\r\nc\r\n');

  const endings = lineDiff('a\nb\n', 'a\r\nb\r\n')!;
  assert.deepEqual(diffCounts(endings), { changes: 1, removed: 2, added: 2 });
  assert.equal(every(endings, 'mine'), 'a\nb\n');
  assert.equal(every(endings, 'theirs'), 'a\r\nb\r\n');
});

test('applyChoices: a last line without an ending does not run into the other side', () => {
  const rs = lineDiff('a\nb', 'a\nb\nc\n')!;
  assert.deepEqual(rs[1], { kind: 'change', a: ['b'], b: ['b\n', 'c\n'], aStart: 1, bStart: 1 });
  assert.equal(every(rs, 'mine'), 'a\nb');
  assert.equal(every(rs, 'theirs'), 'a\nb\nc\n');
  assert.equal(every(rs, 'both'), 'a\nb\nb\nc\n');
  // The added ending follows the file's own.
  assert.equal(every(lineDiff('a\r\nb', 'a\r\nc')!, 'both'), 'a\r\nb\r\nc');
  assert.equal(every(lineDiff('one', 'two')!, 'both'), 'one\ntwo');
  // Both lacking an ending: the result does too.
  assert.equal(every(lineDiff('x\none', 'x\ntwo')!, 'both'), 'x\none\ntwo');
});

test('hunks: each change with at most n shared lines either side', () => {
  const a = ['1', '2', '3', '4', '5', 'old', '6', 'mid', '7', '8', '9', '10'].map((l) => `${l}\n`).join('');
  const b = a.replace('old\n', 'new\n').replace('mid\n', 'MID\n');
  const hs = hunks(lineDiff(a, b)!, 3);
  assert.equal(hs.length, 2);
  assert.deepEqual(hs[0].before, ['3\n', '4\n', '5\n']);
  assert.deepEqual(hs[0].after, ['6\n']);
  assert.deepEqual(hs[1].before, ['6\n']);
  assert.deepEqual(hs[1].after, ['7\n', '8\n', '9\n']);
  assert.deepEqual(hs[0].change.a, ['old\n']);
  assert.deepEqual(hs[1].change.b, ['MID\n']);

  const edges = hunks(lineDiff('first\nkeep\nlast\n', 'FIRST\nkeep\nLAST\n')!, 3);
  assert.deepEqual([edges[0].before, edges[0].after, edges[1].before, edges[1].after], [[], ['keep\n'], ['keep\n'], []]);
  assert.deepEqual(hunks(lineDiff(a, b)!, 0).map((h) => [h.before, h.after]), [[[], []], [[], []]]);
});

test('lineDiff gives up on texts too different to diff quickly, and stays quick on a long note with a few edits', () => {
  const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');
  let t = Date.now();
  assert.equal(lineDiff(lines(1500, 'a'), lines(1500, 'b')), null);
  assert.ok(Date.now() - t < 3000, `gave up after ${Date.now() - t} ms`);

  const long = lines(50_000, 'line');
  const edited = long.replace('line 100\n', 'edited\n').replace('line 30000\n', '').replace('line 49999\n', 'line 49999\nadded\n');
  t = Date.now();
  const rs = lineDiff(long, edited)!;
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`);
  assert.deepEqual(diffCounts(rs), { changes: 3, removed: 2, added: 2 });
  assert.equal(every(rs, 'mine'), long);
  assert.equal(every(rs, 'theirs'), edited);
});

test('property: all "mine" gives the copy back and all "theirs" the original, byte for byte', () => {
  const r = rng(11);
  const pick = (n: number) => (r() * n) | 0;
  const vocab = ['', 'alpha', 'beta', 'gamma', '- [ ] task', '# Heading', 'δ ünïcode', '\t indented', 'emoji 🎉', '  '];
  const text = (lines: string[], ending: string, last: boolean, bom: boolean) =>
    (bom ? '﻿' : '') + lines.map((l, i) => (i < lines.length - 1 || last ? l + (pick(12) === 0 ? '\r\n' : ending) : l)).join('');
  for (let iter = 0; iter < 3000; iter++) {
    const base = Array.from({ length: pick(14) }, () => vocab[pick(vocab.length)]);
    const other = [...base];
    for (let n = pick(5); n > 0; n--) {
      const at = pick(other.length + 1);
      const kind = pick(3);
      if (kind === 0) other.splice(at, 0, vocab[pick(vocab.length)]);
      else if (kind === 1) other.splice(at, 1);
      else other[at] = `changed ${iter}`;
    }
    const ending = pick(3) ? '\n' : '\r\n';
    const a = text(base, ending, pick(4) > 0, pick(10) === 0);
    const b = pick(5) ? text(other, ending, pick(4) > 0, pick(10) === 0) : text(other, ending === '\n' ? '\r\n' : '\n', true, false);
    const rs = lineDiff(a, b);
    assert.ok(rs, `iter ${iter}`);

    assert.ok(sameBytes(every(rs, 'mine'), a), `iter ${iter}: mine`);
    assert.ok(sameBytes(every(rs, 'theirs'), b), `iter ${iter}: theirs`);
    // Regions alternate, none is empty, and each starts where the one before ended.
    let ia = 0;
    let ib = 0;
    rs.forEach((x, k) => {
      if (k) assert.notEqual(x.kind, rs[k - 1].kind, `iter ${iter}: two ${x.kind} regions in a row`);
      assert.deepEqual([x.aStart, x.bStart], [ia, ib], `iter ${iter}: region ${k} start`);
      const [na, nb] = x.kind === 'same' ? [x.lines.length, x.lines.length] : [x.a.length, x.b.length];
      assert.ok(na + nb > 0, `iter ${iter}: empty region`);
      ia += na;
      ib += nb;
    });
    // As few changed lines as possible: the shared lines are a longest common run.
    const split = (s: string) => (s ? s.split(/(?<=\n)/) : []);
    assert.equal(rs.reduce((n, x) => n + (x.kind === 'same' ? x.lines.length : 0), 0), lcsLength(split(a), split(b)), `iter ${iter}: not minimal`);
    // Any mix of choices is made only of the two sides' lines.
    const choices = Array.from({ length: countChanges(rs) }, () => (['mine', 'theirs', 'both'] as const)[pick(3)]);
    const mixed = applyChoices(rs, choices);
    const fromA = new Set(split(a).map((l) => l.replace(/\r?\n$/, '')));
    const fromB = new Set(split(b).map((l) => l.replace(/\r?\n$/, '')));
    for (const l of split(mixed)) assert.ok(fromA.has(l.replace(/\r?\n$/, '')) || fromB.has(l.replace(/\r?\n$/, '')), `iter ${iter}: line ${JSON.stringify(l)}`);
  }
});

test('a conflict is compared line by line only when both sides are text a diff can follow', () => {
  const kind = (c: ReturnType<typeof compareConflict>) => (c.kind === 'lines' ? 'lines' : c.reason);
  assert.equal(kind(compareConflict('n.md', snap('mine\n'), undefined)), 'missing');
  assert.equal(kind(compareConflict('n.md', snap('same\n'), snap('same\n', 2))), 'same');
  assert.equal(kind(compareConflict('n.md', { size: MAX_COMPARE_BYTES + 1, mtime: 1 }, snap('x'))), 'large');
  assert.equal(kind(compareConflict('p.png', snap(Uint8Array.of(0x89, 0x50, 0x4e, 0x47)), snap(Uint8Array.of(0x89, 0x50, 0x4e, 0x48)))), 'binary');
  assert.equal(kind(compareConflict('n.md', snap('a\0b'), snap('a\n'))), 'binary');
  assert.equal(kind(compareConflict('board.canvas', snap('{"nodes":[1]}\n'), snap('{"nodes":[2]}\n'))), 'structured');
  assert.equal(kind(compareConflict('data.json', snap('{"a":1}\n'), snap('{"a":2}\n'))), 'structured');
  const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');
  assert.equal(kind(compareConflict('n.md', snap(lines(1500, 'a')), snap(lines(1500, 'b')))), 'different');

  const text = compareConflict('n.md', snap('one\r\ntwo\r\n'), snap('one\r\nTWO\r\n'));
  assert.equal(text.kind, 'lines');
  if (text.kind === 'lines') assert.deepEqual(diffCounts(text.regions), { changes: 1, removed: 1, added: 1 });
});

test('a byte order mark survives comparing and choosing', () => {
  const mine = encode('﻿title\nmine\n');
  const theirs = encode('﻿title\ntheirs\n');
  assert.deepEqual([...mine.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const c = compareConflict('n.md', snap(mine), snap(theirs));
  assert.equal(c.kind, 'lines');
  if (c.kind !== 'lines') return;
  assert.deepEqual(encode(every(c.regions, 'mine')), mine);
  assert.deepEqual(encode(every(c.regions, 'theirs')), theirs);
  assert.deepEqual(encode(every(c.regions, 'both')), encode('﻿title\nmine\ntheirs\n'));
});

test('a file counts as changed since it was shown by its bytes when known, else by size and time', () => {
  assert.ok(unchangedSince(undefined, undefined));
  assert.ok(!unchangedSince(undefined, snap('new')));
  assert.ok(!unchangedSince(snap('gone'), undefined));
  assert.ok(unchangedSince(snap('same', 1), snap('same', 2)), 'rewritten with the same bytes');
  assert.ok(!unchangedSince(snap('abc', 1), snap('abd', 1)), 'same size and time, other bytes');
  assert.ok(unchangedSince({ size: 9e6, mtime: 5 }, { size: 9e6, mtime: 5 }));
  assert.ok(!unchangedSince({ size: 9e6, mtime: 5 }, { size: 9e6, mtime: 6 }));
  assert.ok(!unchangedSince(snap('small'), { size: 9e6, mtime: 1 }), 'grew past the comparing limit');
});

test('the conflict problem follows the copies still waiting, and goes when the last is resolved', () => {
  const r = { errors: [{ path: 'x.md', message: 'EACCES' }], tooLarge: [], unsent: [] };
  const copies = ['a (conflict phone 20261111-120000).md', 'b (conflict phone 20261111-120000).md'];
  const problems = resultProblems(r, copies, 200);
  assert.deepEqual(problems.map((p) => p.id.split(':')[0]), ['failed-files', 'conflicts']);

  const one = withConflicts(problems, copies.slice(1));
  assert.deepEqual(one[1].files, copies.slice(1));
  assert.equal(one[1].id, `conflicts:${copies[1]}`);
  assert.equal(one[1].title, '1 file changed on two devices');
  assert.equal(one[0], problems[0]);

  assert.deepEqual(withConflicts(problems, []).map((p) => p.id.split(':')[0]), ['failed-files']);
  // Copies alone do not raise the problem between syncs; the next sync does.
  assert.deepEqual(withConflicts([problems[0]], copies), [problems[0]]);
});

test('fileName is the last part of a path', () => {
  assert.equal(fileName('a/b/c.md'), 'c.md');
  assert.equal(fileName('top.md'), 'top.md');
  assert.equal(fileName('dir.v2/README (conflict B 20260102-150405)'), 'README (conflict B 20260102-150405)');
});

const at = new Date(2026, 11, 22, 9, 14, 0);
const copyOf = (path: string, device = 'iPhone', time = at) => conflictCopyName(path, device, time);

test("the files to settle: this device's list first, then any other copy whose original is there", () => {
  const listed = [copyOf('z.md', 'Mac'), copyOf('gone.md', 'Mac'), copyOf('no original.md', 'Mac')];
  const files = ['b.md', 'a.md', 'z.md', 'gone.md', 'plain (conflict of interest).md', copyOf('b.md'), copyOf('a.md'), copyOf('kept alone.md'), listed[0], listed[2]];
  assert.deepEqual(waitingCopies(listed, files), [listed[0], listed[2], copyOf('a.md'), copyOf('b.md')]);
  assert.deepEqual(waitingCopies([], ['a.md', 'b.md']), []);
  // The vault may hold the same name in another Unicode form than the list: it is still one file.
  const name = copyOf('Tiếng.md', 'Mac');
  assert.deepEqual(waitingCopies([name.normalize('NFC')], ['Tiếng.md'.normalize('NFD'), name.normalize('NFD')]), [name.normalize('NFC')]);
  const many = Array.from({ length: 11_000 }, (_, i) => `Folder ${i % 90}/Note ${i}.md`);
  const t = performance.now();
  assert.equal(waitingCopies([], [...many, ...many.slice(0, 50).map((p) => copyOf(p))]).length, 50);
  assert.ok(performance.now() - t < 3000);
});

test('from one file of the list it goes on through the rest and round to those before it', () => {
  assert.deepEqual(startingAt('b', ['a', 'b', 'c', 'd']), ['b', 'c', 'd', 'a']);
  assert.deepEqual(startingAt('a', ['a']), ['a']);
  assert.deepEqual(startingAt('x', ['a', 'b']), ['x', 'a', 'b']);
});

test('several files are counted, and the last says how it went', () => {
  const r = new Round(['a', 'b', 'c', 'd']);
  assert.deepEqual([r.file, r.place], ['a', 'File 1 of 4']);
  assert.ok(r.next('settled'));
  assert.ok(r.next('skipped'));
  assert.deepEqual([r.file, r.place], ['c', 'File 3 of 4']);
  assert.ok(r.next('settled'));
  assert.equal(r.next('settled'), false);
  assert.equal(r.summary, '3 files settled, 1 left for later.');
  r.undone('a');
  r.undone('a');
  assert.equal(r.summary, '2 files settled, 2 left for later.');

  const all = new Round(['a', 'b']);
  all.next('settled');
  all.next('gone');
  assert.equal(all.summary, '1 file settled.');
  const none = new Round(['a', 'b']);
  none.next('skipped');
  none.next('skipped');
  assert.equal(none.summary, 'Nothing was settled: 2 files left for later.');
  const one = new Round(['a']);
  assert.deepEqual([one.place, one.several], ['', false]);
  assert.equal(one.next('settled'), false);
});

test('a copy made here is “This device”; one made elsewhere has its device and time, and nothing said of it is about this one', () => {
  const now = at.getTime() + 3600_000;
  const here = conflictWords(copyOf('n.md', 'Vu’s Mac'), 'Vu’s Mac', true, now);
  assert.deepEqual([here.labels.mine, here.labels.theirs], ['This device', 'Other device']);
  assert.match(here.why('missing'), /Only this device's version is left/);

  const other = conflictWords(copyOf('n.md', 'Kitchen iPad'), 'Vu’s Mac', false, now);
  const day = (y?: 'numeric') => at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: y });
  assert.equal(other.labels.mine, `Kitchen iPad, ${day()} ${timeLabel(at.getTime())}`);
  assert.equal(other.labels.theirs, 'The file as it is now');
  assert.equal(other.labels.keepMine, 'Kitchen iPad');
  assert.equal(conflictWords(copyOf('n.md'), 'Mac', false, new Date(2027, 1, 1).getTime()).labels.mine, `iPhone, ${day('numeric')} ${timeLabel(at.getTime())}`);
  const reasons = ['missing', 'same', 'large', 'binary', 'structured', 'different'] as const;
  const said = [
    ...Object.values(other.labels),
    ...reasons.flatMap((r) => [other.why(r), ...other.choices(r).flatMap((c) => [c.title, c.hint, c.done])]),
    ...[true, false].flatMap((copy) => [other.stale({ copy, original: true }), other.stale({ copy: true, original: copy })]),
  ].join('\n');
  assert.doesNotMatch(said, /this device|other device/i);
  assert.match(said, /Use all from Kitchen iPad/);
  // It is on no list, so nothing promises to take it off one.
  assert.doesNotMatch(said, /list\b/);
  assert.match(here.choices('large')[2].hint, /takes this off the list/);
});

test('a device name written in letters file names replace says nothing about whose copy it is: the list does', () => {
  const copy = copyOf('n.md', '我的手机');
  assert.equal(conflictWords(copy, '电脑', false, 0).labels.keepMine, 'Another device');
  assert.match(conflictWords(copy, '电脑', false, 0).labels.mine, /^Another device, /);
  assert.equal(conflictWords(copy, '我的手机', true, 0).labels.mine, 'This device');
});

test('what each way of settling a whole file does is what it says', () => {
  const w = conflictWords(copyOf('n.md', 'Mac'), 'Mac', true, 0);
  assert.deepEqual(w.choices('same').map((c) => [c.title, c.how]), [['Remove the copy', 'theirs'], ['Keep both files', 'both']]);
  assert.deepEqual(w.choices('missing').map((c) => [c.title, c.how]), [["Keep this device's version", 'mine'], ['Remove the copy', 'theirs'], ['Keep the copy as it is', 'both']]);
  assert.deepEqual(w.choices('binary').map((c) => [c.title, c.how]), [["Keep this device's version", 'mine'], ["Keep the other device's version", 'theirs'], ['Keep both', 'both']]);
  assert.match(w.stale({ copy: false, original: true }), /^“n\.md” changed/);
  assert.match(w.stale({ copy: true, original: true }), /^Both versions changed/);
  assert.match(w.stale({ copy: true, original: false }), /^This device's copy changed/);
});

test('buttons, taps and keys choose the same way, and a first choice moves on to the next change still open', () => {
  const change = (a: string[], b: string[]) => ({ a, b });
  const changes = [change(['a'], ['b']), change(['a'], []), change(['a'], ['b'])];
  const byTap = new Choices(changes);
  const byKey = new Choices(changes);
  const same = () => assert.deepEqual([byKey.at, byKey.picked], [byTap.at, byTap.picked]);
  byTap.choose('theirs');
  byKey.press('2');
  same();
  assert.deepEqual([byTap.at, byTap.left], [1, 2]);
  // Nothing on one side: there is no both to keep, so its key does nothing.
  assert.deepEqual(byKey.offered, ['mine', 'theirs']);
  byKey.press('3');
  same();
  byTap.choose('mine');
  byKey.press('1');
  same();
  byTap.choose('both');
  byKey.press('3');
  same();
  assert.deepEqual(byKey.all, ['theirs', 'mine', 'both']);
  // Changing one's mind stays where it is.
  byKey.press('ArrowLeft');
  byKey.press('ArrowLeft');
  byKey.press('ArrowLeft');
  assert.equal(byKey.at, 0);
  byKey.press('1');
  assert.deepEqual([byKey.at, byKey.all], [0, ['mine', 'mine', 'both']]);
  for (let i = 0; i < 5; i++) byKey.press('ArrowRight');
  assert.equal(byKey.at, 2);

  // An open change before the one chosen is next once those after it are done.
  const later = new Choices(changes);
  later.go(2);
  later.choose('mine');
  assert.equal(later.at, 0);
  assert.equal(later.all, undefined);
  later.chooseAll('theirs');
  assert.deepEqual([later.left, later.all], [0, ['theirs', 'theirs', 'theirs']]);
});

test('with a choice to start from, nothing is left to choose, choosing stays where it is, and what is taken in is counted', () => {
  const c = new Choices([{ a: ['a'], b: ['b'] }, { a: [], b: ['b'] }, { a: ['a'], b: ['b'] }], 'mine');
  assert.deepEqual([c.left, c.taken, c.all], [0, 0, ['mine', 'mine', 'mine']]);
  c.choose('theirs');
  assert.deepEqual([c.at, c.taken], [0, 1]);
  c.go(2);
  c.press('3');
  assert.deepEqual([c.at, c.taken, c.all], [2, 2, ['theirs', 'mine', 'both']]);
  c.press('1');
  assert.deepEqual([c.at, c.taken], [2, 1]);
  c.chooseAll('theirs');
  assert.equal(c.taken, 3);
  c.chooseAll('mine');
  assert.equal(c.taken, 0);
});

test('keys are left alone while text is typed', () => {
  assert.ok(isTextBox({ tagName: 'INPUT' }));
  assert.ok(isTextBox({ tagName: 'textarea' }));
  assert.ok(isTextBox({ tagName: 'DIV', isContentEditable: true }));
  assert.ok(!isTextBox({ tagName: 'BUTTON', isContentEditable: false }));
  assert.ok(!isTextBox(null));
});

test('the sides of a change are drawn without line endings, their changed words marked and wholly new lines told apart', () => {
  const { mine, theirs } = markedLines({ a: ['- [x] order tiles\r\n', '\r\n', '- [ ] return the sink\r\n'], b: ['- [ ] order tiles\n'] });
  assert.deepEqual(mine.map((l) => [l.pieces.map((p) => p.text).join('|'), l.whole]), [['- |[x]| order tiles', false], ['', false], ['- [ ] return the sink', true]]);
  assert.deepEqual(theirs, [{ pieces: [{ text: '- ', changed: false }, { text: '[ ]', changed: true }, { text: ' order tiles', changed: false }], whole: false }]);
  // Nothing marked anywhere: every line is simply shown.
  const apart = markedLines({ a: ['one\n'], b: ['two\n', 'three\n'] });
  assert.ok([...apart.mine, ...apart.theirs].every((l) => !l.whole && l.pieces.length === 1 && !l.pieces[0].changed));
  // However much one change holds, it is ready to draw quickly.
  const long = Array.from({ length: 1500 }, (_, i) => `${i} ${'some words of a long line '.repeat(40)}`);
  const t = performance.now();
  markedLines({ a: long, b: long.map((l) => `${l} more`) });
  assert.ok(performance.now() - t < 3000);
});

test('a side longer than fits on a phone is folded, and says how many marked changes the fold hides', () => {
  const marks = () => [100, 320, 700, 900];
  assert.equal(foldSide(400, 800, marks), undefined);
  assert.deepEqual(foldSide(1000, 800, marks), { height: 320, below: 2 });
  assert.deepEqual(foldSide(1000, 2000, marks), { height: 320, below: 2 }, 'a large window folds as a phone does');
  assert.deepEqual(foldSide(500, 600, marks), { height: 240, below: 3 });
  assert.equal(unfoldLabel(0), 'Show all');
  assert.equal(unfoldLabel(1), 'Show all: 1 marked change further down');
  assert.equal(unfoldLabel(3), 'Show all: 3 marked changes further down');
});

/** A vault in memory. `size` stands in for a file too large to make here. */
class MemoryVault implements SettleFiles {
  files = new Map<string, { data: Uint8Array; mtime: number; size?: number }>();
  clock = 100;
  writes: string[] = [];
  fail = '';

  put(path: string, text: string | Uint8Array, mtime = this.clock++, size?: number): void {
    this.files.set(path, { data: typeof text === 'string' ? encode(text) : text, mtime, size });
  }
  text(path: string): string | undefined {
    const f = this.files.get(path);
    return f && new TextDecoder('utf-8', { ignoreBOM: true }).decode(f.data);
  }
  async look(path: string): Promise<Snapshot | undefined> {
    const f = this.files.get(path);
    if (!f) return undefined;
    const size = f.size ?? f.data.length;
    return { size, mtime: f.mtime, data: size <= MAX_COMPARE_BYTES ? f.data : undefined };
  }
  async read(path: string): Promise<Uint8Array> {
    return this.files.get(path)!.data;
  }
  async write(path: string, data: Uint8Array, mtime?: number): Promise<void> {
    if (path === this.fail) throw new Error('disk full');
    this.writes.push(path);
    this.put(path, data, mtime);
  }
  async putBack(copy: string, original: string): Promise<void> {
    await this.move(copy, original);
  }
  async move(from: string, to: string): Promise<void> {
    this.writes.push(`${from} > ${to}`);
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
  async remove(path: string): Promise<void> {
    this.writes.push(`-${path}`);
    this.files.delete(path);
  }
  async pair(): Promise<Pair> {
    return { copy: await this.look(COPY), original: await this.look('n.md') };
  }
  /** Every file with its text and time. */
  all() {
    return Object.fromEntries([...this.files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, f]) => [p, [this.text(p), f.mtime]]));
  }
}
const COPY = copyOf('n.md');

function conflict(mine: string | Uint8Array = 'mine\n', theirs: string | Uint8Array | null = 'theirs\n'): MemoryVault {
  const v = new MemoryVault();
  v.put(COPY, mine);
  if (theirs !== null) v.put('n.md', theirs);
  return v;
}

test('settling writes what was chosen, and undoing puts both files back as they were, times included', async () => {
  const ways: [How, Record<string, string>][] = [
    [{ text: '﻿both\r\n' }, { 'n.md': '﻿both\r\n' }],
    ['mine', { 'n.md': 'mine\n' }],
    ['theirs', { 'n.md': 'theirs\n' }],
    ['both', { 'n.md': 'theirs\n', [COPY]: 'mine\n' }],
  ];
  for (const [how, left] of ways) {
    const v = conflict();
    const before = v.all();
    const { undo, changed } = await settle(v, COPY, 'n.md', await v.pair(), how);
    assert.equal(changed, undefined);
    assert.deepEqual(Object.fromEntries(Object.entries(v.all()).map(([p, [text]]) => [p, text])), left, JSON.stringify(how));
    assert.equal(await undoSettled(v, undo!), true);
    assert.deepEqual(v.all(), before, JSON.stringify(how));
  }
  assert.match(undoneText({ did: 'replaced' }, 'n.md'), /“n\.md” and its copy are back/);
  assert.match(undoneText({ did: 'kept' }, 'n.md'), /back on the list/);
});

test('a copy whose original is gone takes its name, or is removed, and undoing brings the copy back', async () => {
  for (const [how, left] of [['mine', ['n.md']], ['theirs', []]] as const) {
    const v = conflict('mine\n', null);
    const before = v.all();
    const { undo } = await settle(v, COPY, 'n.md', await v.pair(), how);
    assert.deepEqual([...v.files.keys()], left);
    assert.equal(await undoSettled(v, undo!), true);
    assert.deepEqual(v.all(), before);
  }
});

test('nothing is saved when either file changed since they were compared, and which one is said', async () => {
  const cases: [(v: MemoryVault) => void, { copy: boolean; original: boolean }][] = [
    [(v) => v.put('n.md', 'edited\n'), { copy: false, original: true }],
    [(v) => v.put(COPY, 'edited\n'), { copy: true, original: false }],
    [(v) => v.files.clear(), { copy: true, original: true }],
  ];
  for (const how of ['mine', 'theirs', { text: 'x' }] as const) {
    for (const [edit, changed] of cases) {
      const v = conflict();
      const shown = await v.pair();
      edit(v);
      const now = v.all();
      assert.deepEqual(await settle(v, COPY, 'n.md', shown, how), { changed });
      assert.deepEqual([v.all(), v.writes], [now, []]);
    }
  }
  // An original that came back while its copy was to take its name is not written over.
  const v = conflict('mine\n', null);
  const shown = await v.pair();
  v.put('n.md', 'back\n');
  assert.deepEqual(await settle(v, COPY, 'n.md', shown, 'mine'), { changed: { copy: false, original: true } });
  assert.equal(v.text('n.md'), 'back\n');
});

test('nothing is undone when anything changed since it was saved', async () => {
  for (const how of ['mine', 'theirs', { text: 'merged\n' }] as const) {
    for (const edit of [(v: MemoryVault) => v.put('n.md', 'a later edit\n'), (v: MemoryVault) => v.put(COPY, 'made again\n'), (v: MemoryVault) => v.files.delete('n.md')]) {
      const v = conflict();
      const { undo } = await settle(v, COPY, 'n.md', await v.pair(), how);
      edit(v);
      const now = v.all();
      v.writes = [];
      assert.equal(await undoSettled(v, undo!), false);
      assert.deepEqual([v.all(), v.writes], [now, []]);
    }
  }
  const v = conflict('mine\n', null);
  const { undo } = await settle(v, COPY, 'n.md', await v.pair(), 'mine');
  v.put('n.md', 'edited\n');
  assert.equal(await undoSettled(v, undo!), false);
  assert.equal(v.text('n.md'), 'edited\n');
});

test('a change that comes in right after the save is not taken for what was saved', async () => {
  const v = conflict();
  const remove = v.remove.bind(v);
  v.remove = async (path) => {
    await remove(path);
    v.put('n.md', 'from a sync\n');
  };
  const { undo } = await settle(v, COPY, 'n.md', await v.pair(), { text: 'merged\n' });
  assert.equal(await undoSettled(v, undo!), false);
  assert.equal(v.text('n.md'), 'from a sync\n');
});

test('large files are told apart by size and time and can be undone too, up to what can be held on to', async () => {
  const big = (fill: number) => new Uint8Array(MAX_COMPARE_BYTES + 10).fill(fill);
  for (const how of ['mine', 'theirs'] as const) {
    const v = conflict(big(1), big(2));
    const { undo } = await settle(v, COPY, 'n.md', await v.pair(), how);
    assert.equal(v.files.get('n.md')!.data[0], how === 'mine' ? 1 : 2);
    assert.equal(await undoSettled(v, undo!), true);
    assert.deepEqual([v.files.get(COPY)!.data[0], v.files.get('n.md')!.data[0]], [1, 2]);
  }
  const v = conflict(big(1), big(2));
  const { undo } = await settle(v, COPY, 'n.md', await v.pair(), 'mine');
  v.put('n.md', big(3));
  assert.equal(await undoSettled(v, undo!), false);

  const huge = new MemoryVault();
  huge.put(COPY, 'stands for much more', 1, MAX_UNDO_BYTES);
  huge.put('n.md', 'and this', 2, 1);
  const done = await settle(huge, COPY, 'n.md', await huge.pair(), 'mine');
  assert.deepEqual([done, huge.text('n.md'), huge.files.has(COPY)], [{}, 'stands for much more', false]);
});

test('an undo that fails half way has lost neither version, and a save and an undo never cross', async () => {
  const v = conflict();
  const { undo } = await settle(v, COPY, 'n.md', await v.pair(), { text: 'merged\n' });
  v.fail = 'n.md';
  await assert.rejects(undoSettled(v, undo!), /disk full/);
  assert.deepEqual([v.text(COPY), v.text('n.md')], ['mine\n', 'merged\n']);

  // Two copies of one file: the second is saved while the first is undone. Whichever comes second finds the change.
  const w = conflict();
  const second = copyOf('n.md', 'iPad');
  w.put(second, 'second\n');
  const first = await settle(w, COPY, 'n.md', await w.pair(), 'mine');
  const shown = { copy: await w.look(second), original: await w.look('n.md') };
  const [saved, undone] = await Promise.all([settle(w, second, 'n.md', shown, 'mine'), undoSettled(w, first.undo!)]);
  assert.deepEqual([saved.changed, undone, w.text('n.md')], [undefined, false, 'second\n']);
});
