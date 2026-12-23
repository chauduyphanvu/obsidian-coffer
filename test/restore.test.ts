import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SafetyError, type RepairReport } from '../src/core/engine.ts';
import { lineDiff } from '../src/core/merge.ts';
import { planRestore, tableAt, type CommitSummary } from '../src/core/timeline.ts';
import type { Entry } from '../src/core/types.ts';
import type { VerifyReport } from '../src/core/verify.ts';
import {
  BRING_BACK,
  applyRestore,
  bringBackLabel,
  broughtBack,
  byDay,
  canRepair,
  changesLabel,
  countSteps,
  countable,
  dayLabel,
  deleteLimitCrossed,
  describeCleanup,
  describeRepair,
  describeVerify,
  deviceLabel,
  historyFailure,
  diffLines,
  MomentPages,
  PastLinks,
  folderQuery,
  folderTree,
  keepOut,
  lineChanges,
  matchesFolderQuery,
  matchesQuery,
  momentLabel,
  placeRestored,
  previewVersion,
  repeatsDay,
  restoreSteps,
  sameSteps,
  scopeName,
  sentNote,
  sizeLabel,
  stepSummary,
  timeLabel,
  timeLabels,
} from '../src/plugin/restore.ts';
import { MAX_COMPARE_BYTES } from '../src/plugin/status.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { Device } from './helpers.ts';

const encode = (s: string) => new TextEncoder().encode(s);
const entry = (id: string): Entry => ({ size: 1, mtime: 0, chunks: [{ id, pack: 'p', off: 0, len: 1, size: 1 }] });

test('a restore plan becomes removals first, then writes, each in path order, without the protected paths', () => {
  const current = new Map([['a.md', entry('a0')], ['z.md', entry('z0')], ['c.md', entry('c0')], ['Private/y.md', entry('y0')]]);
  const plan = {
    write: [
      { path: 'b.md', entry: entry('b1') },
      { path: 'a.md', entry: entry('a1') },
      { path: '.obsidian/plugins/coffer/main.js', entry: entry('m1') },
      { path: 'Private/x.md', entry: entry('x1') },
    ],
    remove: ['z.md', 'c.md', 'Private/y.md'],
  };
  const { steps, left } = restoreSteps(plan, current, keepOut(['Private/'], ['.obsidian/plugins/coffer']));
  assert.deepEqual(steps.map((s) => [s.kind, s.path]), [['remove', 'c.md'], ['remove', 'z.md'], ['change', 'a.md'], ['add', 'b.md']]);
  assert.equal(steps[2].entry, plan.write[1].entry);
  assert.equal(left, 3);
  assert.deepEqual(countSteps(steps), { add: 1, change: 1, remove: 2 });
  assert.ok(sameSteps(steps, restoreSteps(plan, current, keepOut(['Private/'], ['.obsidian/plugins/coffer'])).steps));
  assert.ok(!sameSteps(steps, steps.slice(1)));
  assert.ok(!sameSteps(steps, steps.map((s) => (s.path === 'b.md' ? { ...s, kind: 'change' as const } : s))));
});

test('kept out: excluded patterns and whole folders, but not a folder that only starts with the same name', () => {
  const kept = keepOut(['*.tmp', 'Private/', '.obsidian/workspace*.json'], ['.obsidian/plugins/coffer/']);
  assert.ok(kept('notes/draft.tmp'));
  assert.ok(kept('Private/a/b.md'));
  assert.ok(kept('.obsidian/workspace-mobile.json'));
  assert.ok(kept('.obsidian/plugins/coffer/data.json'));
  assert.ok(kept('.obsidian/plugins/coffer/main.js'), "the plugin's own code is never rolled back by a restore");
  assert.ok(!kept('.obsidian/plugins/coffer-extra/main.js'));
  assert.ok(!kept('Privateer.md'));
  assert.ok(!kept('notes/a.md'));
  assert.ok(keepOut([], ['.obsidian'])('.obsidian/app.json'), 'the settings folder when it does not sync on this device');
});

test('what a restore will do and did, in one sentence that reads right for one', () => {
  assert.equal(stepSummary({ add: 3, change: 2, remove: 1 }), '3 files will be brought back, 2 changed and 1 removed.');
  assert.equal(stepSummary({ add: 0, change: 1, remove: 0 }), '1 file will be changed.');
  assert.equal(stepSummary({ add: 0, change: 2, remove: 5 }), '2 files will be changed and 5 removed.');
  assert.equal(stepSummary({ add: 0, change: 0, remove: 0 }), 'Nothing needs to change: it already matches that time.');
  assert.equal(stepSummary({ add: 1, change: 0, remove: 0 }, true), '1 file was brought back.');
  assert.equal(stepSummary({ add: 1200, change: 0, remove: 3 }, true), '1,200 files were brought back and 3 removed.');
  assert.equal(scopeName(''), 'the whole vault');
  assert.equal(scopeName('Projects/2026/'), '“Projects/2026”');
  assert.equal(changesLabel({ added: 3, changed: 0, deleted: 1 }), '3 added, 1 deleted');
  assert.equal(changesLabel({ added: 0, changed: 0, deleted: 0 }), 'no files changed');
  assert.equal(deviceLabel('phone', 'phone'), 'this device');
  assert.equal(deviceLabel('laptop', 'phone'), 'laptop');
});

test('a deleted file comes back where it was, or beside what has its name now, never on top of another', () => {
  const taken = new Set(['notes/a.md', 'notes/a (restored).md', 'readme', 'n.v2/x', '.gitignore'].map((p) => p.toLowerCase()));
  const to = placeRestored(['notes/free.md', 'notes/a.md', 'README', 'n.v2/x', '.gitignore', 'notes/free.md'.replace('free', 'Free')], taken);
  assert.deepEqual([...to.values()], ['notes/free.md', 'notes/a (restored 2).md', 'README (restored)', 'n.v2/x (restored)', '.gitignore (restored)', 'notes/Free (restored).md']);
  assert.ok(taken.has('notes/a (restored 2).md'), 'what was placed counts as taken for the next restore');
  const nfd = 'ý.md'.normalize('NFD');
  assert.equal(placeRestored([nfd], new Set(['ý.md'.normalize('NFC')])).get(nfd), `${nfd.slice(0, -3)} (restored).md`);
});

test('the delete limit predicted after a restore is the one the engine enforces', async () => {
  for (const [files, remove, write] of [[13, 12, 0], [13, 10, 0], [40, 20, 0], [40, 21, 0], [40, 25, 4], [40, 25, 5]]) {
    const a = new Device('A', new MemoryStore(), { now: 1_800_000_000_000 });
    for (let i = 0; i < files; i++) a.fs.put(`n${i}.md`, `${i}\n`);
    await a.sync();
    for (let i = 0; i < remove; i++) a.fs.files.delete(`n${i}.md`);
    for (let i = 0; i < write; i++) a.fs.put(`new${i}.md`, `new ${i}\n`);
    const crossed = deleteLimitCrossed(write, remove, files, a.config);
    const refused = await a.sync().then(() => false, (e) => e instanceof SafetyError);
    assert.equal(refused, crossed !== undefined, `${files} files, ${remove} removed, ${write} written`);
  }
  assert.equal(deleteLimitCrossed(0, 12, 13, { maxDeleteCount: 10, maxDeleteFraction: 0.5 }), 10);
  assert.equal(deleteLimitCrossed(0, 30, 45, { maxDeleteCount: 10, maxDeleteFraction: 0.5 }), 22);
});

test('restoring the vault to an earlier time: protected paths stay, only the restore\'s own deletions get past the guard, and the other device carries them out', async () => {
  const clock = { now: 1_800_000_000_000 };
  const store = new MemoryStore(() => clock.now);
  const a = new Device('A', store, clock, { exclude: ['Private/'] });
  const b = new Device('B', store, clock);
  a.fs.put('keep.md', 'keep v1\n');
  for (let i = 0; i < 3; i++) a.fs.put(`notes/${i}.md`, `note ${i}\n`);
  await a.sync();
  const then = clock.now;
  clock.now += 60_000;
  a.fs.put('keep.md', 'keep v2\n');
  for (let i = 0; i < 15; i++) a.fs.put(`drafts/${i}.md`, `draft ${i}\n`);
  await a.sync();
  await b.sync();
  b.fs.put('Private/p.md', 'only synced by B\n');
  clock.now += 60_000;
  await b.sync();
  await a.sync();

  // What the plugin reads: the engine's own view, whose table is current even when the last sync had nothing to save.
  const { repo, st, cfg, now } = await a.engine.view();
  const past = await tableAt(repo, st.remote, st.lastSeq, cfg, now, then);
  const kept = keepOut(a.config.exclude, []);
  const { steps, left } = restoreSteps(planRestore(st.remote, past.files), st.remote, kept);
  assert.equal(left, 1, "B's file in a folder this device leaves out is not removed");
  assert.deepEqual(countSteps(steps), { add: 0, change: 1, remove: 15 });

  const apply = async () => {
    for (const s of steps) if (s.kind === 'remove') a.fs.files.delete(s.path);
    for (const s of steps) if (s.entry) a.fs.put(s.path, await a.engine.readVersion(s.entry));
  };
  await apply();
  const removed = steps.filter((s) => s.kind === 'remove').map((s) => s.path);
  await assert.rejects(a.sync(), SafetyError, 'a plain sync takes them for files that vanished');
  await assert.rejects(a.engine.sync({ allowDeletes: removed.slice(0, 3) }), SafetyError, 'the deletions not named still count');
  assert.equal((await a.engine.sync({ allowDeletes: removed })).deletedRemote, 15);
  clock.now += 60_000;
  // The commit says the deletions were confirmed, so the other device carries them out without pausing.
  await b.sync();
  assert.deepEqual(
    Object.fromEntries([...b.fs.files.keys()].sort().map((p) => [p, b.fs.text(p)])),
    { 'Private/p.md': 'only synced by B\n', 'keep.md': 'keep v1\n', 'notes/0.md': 'note 0\n', 'notes/1.md': 'note 1\n', 'notes/2.md': 'note 2\n' },
  );
});

test('a restore leaves every file with changes this device has not synced as it is: one the sync before could not send, and one edited while it runs', async () => {
  const clock = { now: 1_800_000_000_000 };
  const a = new Device('A', new MemoryStore(() => clock.now), clock);
  for (const n of ['a', 'b', 'c', 'd']) a.fs.put(`notes/${n}.md`, `${n}1\n`);
  await a.sync();
  const then = clock.now;
  clock.now += 60_000;
  for (const n of ['a', 'b']) a.fs.put(`notes/${n}.md`, `${n}2\n`);
  a.fs.files.delete('notes/c.md');
  a.fs.put('notes/new.md', 'new\n');
  a.fs.put('notes/newer.md', 'newer\n');
  await a.sync();

  // Not sent: as when the note changed while the sync before the restore read it, so that sync skipped it.
  a.fs.put('notes/a.md', 'a3, not synced yet\n');
  const { repo, st, cfg, now } = await a.engine.view();
  const past = await tableAt(repo, st.remote, st.lastSeq, cfg, now, then);
  const { steps } = restoreSteps(planRestore(st.remote, past.files, 'notes'), st.remote, () => false);
  assert.deepEqual(steps.map((s) => [s.kind, s.path]), [
    ['remove', 'notes/new.md'], ['remove', 'notes/newer.md'], ['change', 'notes/a.md'], ['change', 'notes/b.md'], ['add', 'notes/c.md'],
  ]);
  const synced = new Map([...st.synced].map(([k, s]) => [k, { lsize: s.lsize, lmtime: s.lmtime }]));
  let typed = false;
  const target = {
    stat: (p: string) => a.fs.stat(p),
    write: (p: string, data: Uint8Array) => a.fs.write(p, data).then(() => undefined),
    remove: async (p: string) => {
      if (p === 'notes/new.md') a.fs.put('notes/newer.md', 'newer, edited while restoring\n');
      await a.fs.remove(p);
    },
    read: (e: Entry) => {
      if (!typed) {
        // The user goes on writing while the restore downloads: a note it is about to change, and one it is about to bring back.
        a.fs.put('notes/b.md', 'b, typed while restoring\n');
        a.fs.put('notes/c.md', 'typed while restoring\n');
        typed = true;
      }
      return a.engine.readVersion(e);
    },
  };
  const { done, failed } = await applyRestore(steps, synced, target, 1);
  assert.deepEqual(done.map((s) => s.path).sort(), ['notes/new.md']);
  assert.deepEqual(failed.map((f) => f.path).sort(), ['notes/a.md', 'notes/b.md', 'notes/c.md', 'notes/newer.md']);
  assert.match(failed[0].message, /^Changed on this device and not synced yet, so it was left as it is/);
  assert.equal(a.fs.text('notes/a.md'), 'a3, not synced yet\n');
  assert.equal(a.fs.text('notes/b.md'), 'b, typed while restoring\n');
  assert.equal(a.fs.text('notes/c.md'), 'typed while restoring\n');
  assert.equal(a.fs.text('notes/newer.md'), 'newer, edited while restoring\n');
  assert.equal(a.fs.text('notes/d.md'), 'd1\n');
  assert.ok(!a.fs.files.has('notes/new.md'));
});

test('a clean-up says what it deleted and what it packed tighter, or that nothing needed doing', () => {
  const none = { packsDeleted: 0, bytesFreed: 0, snapshotsDeleted: 0, packsCombined: 0, packsWritten: 0, bytesMoved: 0, bytesFreedLater: 0 };
  assert.equal(describeCleanup(none), 'Nothing needed cleaning up: no stored version has expired, and the stored data is already packed tightly.');
  assert.equal(
    describeCleanup({ ...none, packsDeleted: 3, bytesFreed: 2_500_000, snapshotsDeleted: 1 }),
    'Deleted 3 storage objects (2.5 MB) and 1 old overview of the vault that no version you can restore needs.',
  );
  assert.equal(describeCleanup({ ...none, snapshotsDeleted: 2 }), 'Deleted 2 old overviews of the vault that no version you can restore needs.');
  assert.equal(
    describeCleanup({ ...none, packsDeleted: 1, bytesFreed: 400, packsCombined: 5, packsWritten: 1, bytesMoved: 1_200_000, bytesFreedLater: 9_000_000 }),
    'Deleted 1 storage object (400 bytes) that no version you can restore needs. ' +
      'Copied the data still in use out of 5 small or mostly unused storage objects into 1 new one (1.2 MB). ' +
      'The old ones (9.0 MB) are deleted by a later clean-up, once no version you can restore reads them.',
  );
});

test('days and times read as a person says them, with seconds only where two share a minute', () => {
  const now = new Date(2026, 10, 11, 15, 0).getTime();
  assert.equal(dayLabel(new Date(2026, 10, 11, 0, 5).getTime(), now), 'Today');
  assert.equal(dayLabel(new Date(2026, 10, 10, 23, 59).getTime(), now), 'Yesterday');
  const earlier = dayLabel(new Date(2026, 10, 9, 12).getTime(), now);
  assert.match(earlier, /9/);
  assert.doesNotMatch(earlier, /2026/);
  assert.match(dayLabel(new Date(2025, 10, 9, 12).getTime(), now), /2025/);
  assert.equal(momentLabel(new Date(2026, 10, 11, 14, 32).getTime(), now), `today at ${timeLabel(new Date(2026, 10, 11, 14, 32).getTime())}`);
  assert.match(momentLabel(new Date(2026, 10, 10, 9).getTime(), now), /^yesterday at /);
  assert.match(momentLabel(new Date(2026, 10, 2, 9).getTime(), now), /^on .*2.* at /);

  const t = new Date(2026, 10, 11, 14, 32, 5).getTime();
  const labels = timeLabels([t, t + 10_000, t + 5 * 60_000]);
  assert.notEqual(labels[0], labels[1]);
  assert.equal(labels[0], timeLabel(t, true));
  assert.equal(labels[2], timeLabel(t + 5 * 60_000));
  assert.deepEqual(timeLabels([NaN, t]), [timeLabel(NaN), timeLabel(t)], 'a time that is no date does not stop the list');

  const items = [now - 1000, now - 2000, now - 86_400_000 * 1.5, now - 86_400_000 * 2];
  assert.deepEqual(byDay(items, (x) => x, now).map((d) => [d.day, d.items.length]), [['Today', 2], ['Yesterday', 1], [dayLabel(items[3], now), 1]]);
  assert.equal(repeatsDay(byDay(items, (x) => x, now)), false);
});

test('a list of the past keeps the order things were synced in when clocks disagree, with a day heading again where the day changes back', () => {
  const now = new Date(2026, 10, 11, 15, 0).getTime();
  const today = new Date(2026, 10, 11, 0, 10).getTime();
  // A phone whose clock is behind synced in between, stamping yesterday.
  const items = [today + 60_000, new Date(2026, 10, 10, 23, 58).getTime(), today, new Date(2026, 10, 10, 23, 50).getTime()];
  const groups = byDay(items, (x) => x, now);
  assert.deepEqual(groups.map((d) => [d.day, d.items]), [['Today', [items[0]]], ['Yesterday', [items[1]]], ['Today', [items[2]]], ['Yesterday', [items[3]]]]);
  assert.equal(repeatsDay(groups), true);
});

const moment = (seq: number): CommitSummary => ({ seq, time: seq * 1000, device: 'd', added: 1, changed: 0, deleted: 0 });

/** Pages over two histories, opened when the test says; `place` is what is chosen when one is opened. */
function pagesOver(histories: Record<string, number[]>) {
  const h = { place: 'vault', opening: [] as { place: string; open: () => void; fail: (e: Error) => void }[] };
  const pages = new MomentPages<string>(
    () =>
      new Promise((resolve, reject) => {
        const place = h.place;
        h.opening.push({ place, open: () => resolve(place), fail: reject });
      }),
    async (look, beforeSeq) => histories[look].filter((seq) => beforeSeq === undefined || seq < beforeSeq).slice(0, 2).map(moment),
    2,
  );
  return { h, pages };
}

test("earlier times: a slow answer for the place chosen before never fills the list, nor the history its next pages come from", async () => {
  const { h, pages } = pagesOver({ vault: [90, 80, 70], share: [9, 8, 7, 6, 5] });
  const vault = pages.next();
  assert.equal(pages.loading, true);
  h.place = 'share';
  pages.reset();
  const share = pages.next();
  h.opening[1].open();
  assert.equal(await share, true);
  assert.deepEqual(pages.moments.map((m) => m.seq), [9, 8]);
  h.opening[0].open();
  assert.equal(await vault, false, 'the vault, chosen first, answers last');
  assert.equal(pages.look, 'share');
  assert.equal(pages.loading, false);
  assert.equal(await pages.next(), true);
  assert.equal(await pages.next(), true);
  assert.deepEqual(pages.moments.map((m) => m.seq), [9, 8, 7, 6, 5]);
  assert.equal(pages.more, false);
  assert.equal(h.opening.length, 2, 'the history is opened once per place');
});

test('earlier times: a failure for the place chosen before is dropped; one for the place shown is thrown, and the next try opens it again', async () => {
  const { h, pages } = pagesOver({ vault: [3, 2, 1], share: [1] });
  const vault = pages.next();
  assert.equal(await pages.next(), false, 'one page at a time');
  h.place = 'share';
  pages.reset();
  const share = pages.next();
  h.opening[0].fail(new Error('offline'));
  assert.equal(await vault, false);
  assert.equal(pages.loading, true);
  h.opening[1].fail(new Error('offline'));
  await assert.rejects(share, /offline/);
  assert.equal(pages.loading, false);
  const again = pages.next();
  h.opening[2].open();
  assert.equal(await again, true);
  assert.deepEqual(pages.moments.map((m) => m.seq), [1]);
});

test('bringing back lines of a version: how many places, on the button and in the notice', () => {
  const now = new Date(2026, 10, 11, 15).getTime();
  const at = (day: number) => new Date(2026, 10, day, 14, 2).getTime();
  assert.deepEqual([0, 1, 2].map(bringBackLabel), ['Bring back', 'Bring back 1 place', 'Bring back 2 places']);
  assert.equal(BRING_BACK.taken!(2, 5), '2 of 5 to bring back');
  assert.equal(broughtBack(2, 'Home/Groceries.md', at(10), now), `Brought back 2 places in “Groceries” from the version of yesterday at ${timeLabel(at(10))}.`);
  assert.match(broughtBack(1, 'style.css', at(2), now), /^Brought back 1 place in “style\.css” from the version of (?!on )\S.*2.* at /);
});

test('a filter filled in with a folder shows what was in that folder, not every path with its name in it, until something else is typed', () => {
  const paths = ['Work/a.md', 'Work/2026/b.md', 'Homework/c.md', 'Old/work/d.md', 'Workshop.md'];
  const shown = (query: string, folder: string) => paths.filter(matchesFolderQuery(query, folder));
  assert.equal(folderQuery('Work'), 'Work/');
  assert.deepEqual(shown(folderQuery('Work'), 'Work'), ['Work/a.md', 'Work/2026/b.md']);
  assert.deepEqual(shown('Work/ b', 'Work'), ['Work/2026/b.md']);
  assert.deepEqual(shown('', 'Work'), paths, 'emptied, it shows everything');
  assert.deepEqual([folderQuery(''), ...shown('', '')], ['', ...paths]);
  assert.ok(matchesFolderQuery(folderQuery('Café'.normalize('NFD')), 'Café'.normalize('NFD'))('Café/x.md'.normalize('NFC')));
});

test('sizes, filters and which files are worth counting lines for', () => {
  assert.deepEqual([0, 1, 999, 1000, 1500, 9_960, 12_345, 999_999, 1.2e9].map(sizeLabel), ['0 bytes', '1 byte', '999 bytes', '1.0 KB', '1.5 KB', '10 KB', '12 KB', '1.0 MB', '1.2 GB']);
  const path = 'Projects/2026/Plan ý.md';
  assert.ok(matchesQuery('plan')(path));
  assert.ok(matchesQuery('  PROJ   plan ')(path));
  assert.ok(matchesQuery('')(path));
  assert.ok(matchesQuery('ý'.normalize('NFD'))(path));
  assert.ok(!matchesQuery('plan notes')(path));
  assert.ok(countable('a.md', 100));
  assert.ok(countable('board.canvas', 100));
  assert.ok(!countable('photo.png', 100));
  assert.ok(!countable('a.md', MAX_COMPARE_BYTES + 1));
});

test('lines added and removed between two versions, and nothing for files that are not text', () => {
  assert.deepEqual(lineChanges(encode('a\nb\n'), encode('a\nB\nc\n')), { added: 2, removed: 1 });
  assert.deepEqual(lineChanges(encode('same\n'), encode('same\n')), { added: 0, removed: 0 });
  assert.equal(lineChanges(Uint8Array.of(0x89, 0x50, 0, 1), encode('a\n')), undefined);
});

test('changes show every changed line with a little shared text around it, and say how much they skip', () => {
  const text = (n: number, edit: (i: number) => string | null = () => null) =>
    Array.from({ length: n }, (_, i) => edit(i) ?? `line ${i}`).map((l) => `${l}\n`).join('');
  const one = diffLines(lineDiff(text(20), text(20, (i) => (i === 10 ? 'TEN' : null)))!, 3);
  assert.deepEqual(one, [
    { kind: 'gap', lines: 7 },
    { kind: 'same', text: 'line 7' },
    { kind: 'same', text: 'line 8' },
    { kind: 'same', text: 'line 9' },
    { kind: 'removed', text: 'line 10' },
    { kind: 'added', text: 'TEN' },
    { kind: 'same', text: 'line 11' },
    { kind: 'same', text: 'line 12' },
    { kind: 'same', text: 'line 13' },
    { kind: 'gap', lines: 6 },
  ]);
  // Six shared lines between two changes are shown whole rather than as a gap of none.
  const two = diffLines(lineDiff(text(12), text(12, (i) => (i === 2 || i === 9 ? `X${i}` : null)))!, 3);
  assert.equal(two.filter((l) => l.kind === 'gap').length, 0);
  assert.deepEqual(two.slice(0, 3).map((l) => l.kind), ['same', 'same', 'removed']);
  assert.deepEqual(diffLines(lineDiff('a\r\n', 'b\r\n')!, 3), [{ kind: 'removed', text: 'a' }, { kind: 'added', text: 'b' }]);
});

test('a changed line says which line it is compared with word by word, by its place in the list', () => {
  const lines = diffLines(lineDiff('top\nwe leave on Friday\nend\n', 'top\nnew first line\nwe leave on Monday\nend\n')!, 3);
  assert.deepEqual(lines, [
    { kind: 'same', text: 'top' },
    { kind: 'removed', text: 'we leave on Friday', partner: 3 },
    { kind: 'added', text: 'new first line' },
    { kind: 'added', text: 'we leave on Monday', partner: 1 },
    { kind: 'same', text: 'end' },
  ]);
  // Places count the gaps and every change before.
  const long = Array.from({ length: 20 }, (_, i) => `line number ${i}\n`).join('');
  const later = diffLines(lineDiff(long, long.replace('number 2\n', 'number two\n').replace('number 15\n', 'number fifteen\n'))!, 1);
  for (const [i, l] of later.entries()) {
    if (l.kind !== 'added' && l.kind !== 'removed') continue;
    const other = later[l.partner!];
    assert.equal(other.kind, l.kind === 'added' ? 'removed' : 'added');
    assert.equal(other.kind === 'added' || other.kind === 'removed' ? other.partner : undefined, i);
  }
  assert.equal(later.filter((l) => l.kind === 'added').length, 2);
});

test('a version is shown as changes against the file now, or whole, or only as facts', () => {
  const kind = (p: ReturnType<typeof previewVersion>) => (p.kind === 'text' || p.kind === 'facts' ? `${p.kind}:${p.why}` : p.kind);
  assert.equal(kind(previewVersion(undefined, encode('x'))), 'facts:large');
  assert.equal(kind(previewVersion(Uint8Array.of(0x89, 0, 1), encode('x'))), 'facts:binary');
  assert.equal(kind(previewVersion(encode('old\n'), null)), 'text:missing');
  assert.equal(kind(previewVersion(encode('old\n'), undefined)), 'text:different');
  assert.equal(kind(previewVersion(encode('same\n'), encode('same\n'))), 'same');
  const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');
  assert.equal(kind(previewVersion(encode(lines(1500, 'a')), encode(lines(1500, 'b')))), 'text:different');
  const p = previewVersion(encode('title\nold line\nend\n'), encode('title\nnew line\nmore\nend\n'));
  assert.equal(p.kind, 'changes');
  if (p.kind !== 'changes') return;
  assert.deepEqual([p.added, p.removed], [1, 2], 'restoring adds the version\'s lines and removes the ones only the file now has');
  assert.equal(p.text, 'title\nold line\nend\n');
  assert.deepEqual(p.lines.filter((l) => l.kind !== 'same').map((l) => [l.kind, 'text' in l ? l.text : '']), [['removed', 'new line'], ['removed', 'more'], ['added', 'old line']]);
});

test('a storage check reads as what was checked, and each kind of problem once with the files it affects', () => {
  const report = (over: Partial<VerifyReport> = {}): VerifyReport => ({ deep: false, commits: 120, snapshot: 100, files: 1, packs: 3, chunks: 0, bytes: 0, problems: [], ...over });
  const ok = describeVerify(report());
  assert.equal(ok.ok, true);
  assert.equal(ok.title, 'No damage found');
  assert.equal(ok.detail, 'Checked 1 file, the history of 120 syncs and 3 storage objects.');
  assert.match(describeVerify(report({ deep: true, bytes: 12_300_000 })).detail, /downloaded 12 MB/);

  const bad = describeVerify(
    report({
      problems: [
        { message: 'Commit 7 is missing', object: 'log/000000000007' },
        { message: 'Pack p1 is missing', object: 'pack/p1', paths: ['b.md', 'a.md'] },
        { message: 'Pack p2 is missing', object: 'pack/p2', paths: ['a.md', 'c.md'] },
        { message: 'odd' },
      ],
    }),
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.title, '4 problems found');
  assert.deepEqual(bad.findings.map((f) => [f.title, f.files, f.messages.length]), [
    ['Stored file data is missing or damaged', ['a.md', 'b.md', 'c.md'], 2],
    ['Part of the sync history is missing or damaged', [], 1],
    ['Something in storage does not add up', [], 1],
  ]);

  // Data only earlier versions need is its own kind of problem, listing the files whose earlier versions are lost, and the current files are said to be fine.
  const earlier = describeVerify(
    report({
      problems: [
        { message: 'Pack p9 is missing: earlier versions of 2 files cannot be restored, though the current files are fine', object: 'pack/p9', earlier: ['z.md', 'old.md'] },
        { message: 'Pack p3 is missing: earlier versions of 1 file cannot be restored, though the current files are fine', object: 'pack/p3', earlier: ['old.md'] },
        { message: 'Pack p1 is missing', object: 'pack/p1', paths: ['a.md'] },
      ],
    }),
  );
  assert.equal(earlier.title, '3 problems found');
  assert.deepEqual(earlier.findings.map((f) => [f.title, f.tone, f.files, f.messages.length]), [
    ['Stored file data is missing or damaged', 'critical', ['a.md'], 1],
    ['Earlier versions can no longer be restored', 'warning', ['old.md', 'z.md'], 2],
  ]);
  assert.match(earlier.findings[1].detail, /current version of these files is fine/);
  assert.equal(canRepair(report({ problems: [{ message: 'x', object: 'pack/p3', earlier: ['old.md'] }] })), false, 'no device has what only an earlier version needs');
  assert.equal(canRepair(report({ problems: [{ message: 'x', object: 'pack/p3', earlier: ['old.md'] }, { message: 'y', object: 'pack/p1', paths: ['a.md'] }] })), true);
  assert.equal(canRepair(report({ problems: [{ message: 'x', object: 'log/000000000007' }] })), false);
});

test('a repair reads as what was stored again, what is still missing and what history lost, each with its files', () => {
  const report = (over: Partial<RepairReport> = {}): RepairReport => ({ repaired: [], unrepaired: [], historyOnly: [], chunks: 0, ...over });
  // A listing says what is there and how long it is, not what is inside: only the thorough repair reads it.
  assert.deepEqual(describeRepair(report()), {
    ok: true,
    title: 'Nothing to repair',
    detail: 'Every stored object that your files and their history need is there and has its full size. A quick look cannot read what is inside them: the thorough check does.',
    groups: [],
  });
  assert.equal(
    describeRepair(report(), true).detail,
    'Every stored object that your files and their history need is there and has its full size, and what your files use was read and is intact.',
  );

  const fixed = describeRepair(report({ repaired: ['a.md', 'b.md'], chunks: 3 }));
  assert.deepEqual([fixed.ok, fixed.title, fixed.detail], [true, 'Repaired 2 files', 'Stored 3 pieces of data again.']);
  assert.deepEqual(fixed.groups.map((g) => [g.title, g.tone, g.files]), [['Stored again from this device', 'ok', ['a.md', 'b.md']]]);
  assert.match(describeRepair(report({ repaired: ['a.md'] })).detail, /nothing had to be uploaded/);

  const none = describeRepair(report({ unrepaired: ['c.md'] }));
  assert.deepEqual([none.ok, none.title, none.detail], [false, '1 file could not be repaired', 'Nothing could be stored again.']);
  assert.deepEqual(none.groups.map((g) => [g.title, g.tone]), [['Still missing: run this on a device that has them', 'critical']]);

  const all = describeRepair(report({ repaired: ['a.md'], unrepaired: ['c.md', 'd.md'], historyOnly: ['e.md'], chunks: 1 }));
  assert.deepEqual([all.ok, all.title, all.detail], [false, '2 files could not be repaired', 'Repaired 1 file. Stored 1 piece of data again.']);
  assert.deepEqual(all.groups.map((g) => [g.title, g.tone, g.files]), [
    ['Stored again from this device', 'ok', ['a.md']],
    ['Still missing: run this on a device that has them', 'critical', ['c.md', 'd.md']],
    ['Earlier versions that can no longer be restored', 'warning', ['e.md']],
  ]);

  // Earlier versions lost, current ones fine: nothing to repair, though history says what is gone.
  const past = describeRepair(report({ historyOnly: ['e.md'] }));
  assert.deepEqual([past.ok, past.title, past.groups.map((g) => g.title)], [true, 'Nothing to repair', ['Earlier versions that can no longer be restored']]);
  assert.match(past.detail, /^Every stored object that your files need is there and has its full size\. A quick look cannot read what is inside them/);
  assert.match(describeRepair(report({ historyOnly: ['e.md'] }), true).detail, /read and is intact\.$/);
});

test('restored files are sent by the next sync, or kept here on a place that only receives', () => {
  assert.equal(sentNote(1, false), 'The next sync sends it to your other devices.');
  assert.equal(sentNote(3, false), 'The next sync sends them to your other devices.');
  assert.equal(sentNote(1, true), 'The restored file stays on this device and is not sent, because this device only receives changes.');
  assert.equal(sentNote(2, true), 'The restored files stay on this device and are not sent, because this device only receives changes.');
});

test('a version whose data is gone says so, not that sync is stopped', () => {
  const gone = historyFailure(new Error('Remote pack 8e778eb8f19466f74ca265a2ac482f02 is missing'));
  assert.match(gone, /^The data of this version is no longer in storage, so it cannot be restored\. The files on this device are untouched\./);
  assert.match(gone, /\(Remote pack 8e778eb8f19466f74ca265a2ac482f02 is missing\)$/);
  assert.ok(!/sync is stopped/i.test(gone));
  assert.equal(historyFailure(new Error('fetch failed')), "Can't reach the storage. Sync tries again on its own. (fetch failed)");
  assert.match(historyFailure(new Error('Remote commit 7 is missing, though a snapshot was taken at it')), /^Synced data in storage is damaged\. Sync is stopped/, 'the log itself, which a sync reads too');
  assert.equal(historyFailure(new Error('odd')), 'odd');
});

test('links in a past note lead to the files of that time, as Obsidian resolves them', () => {
  const links = new PastLinks(['Welcome.md', 'Notes/Plan.md', 'Notes/Sub/Plan.md', 'Archive/Old/Plan.md', 'Notes/pic.png', 'Daily/2026-11-01.md', 'Deep/Down/Here/Only.md']);
  assert.equal(links.resolve('Welcome', 'Notes/Plan.md'), 'Welcome.md');
  assert.equal(links.resolve('welcome#Heading|shown', 'Notes/Plan.md'), 'Welcome.md');
  assert.equal(links.resolve('Notes/Plan.md', 'Welcome.md'), 'Notes/Plan.md');
  assert.equal(links.resolve('Plan', 'Notes/Sub/Other.md'), 'Notes/Sub/Plan.md', 'the one beside the note');
  assert.equal(links.resolve('Plan', 'Welcome.md'), 'Notes/Plan.md', 'the one nearest the root');
  assert.equal(links.resolve('Old/Plan', 'Welcome.md'), 'Archive/Old/Plan.md');
  assert.equal(links.resolve('pic.png', 'Daily/2026-11-01.md'), 'Notes/pic.png');
  assert.equal(links.resolve('Only', 'Welcome.md'), 'Deep/Down/Here/Only.md');
  assert.equal(links.resolve('#Heading', 'Notes/Plan.md'), 'Notes/Plan.md');
  assert.equal(links.resolve('Missing', 'Welcome.md'), undefined);
  assert.equal(links.resolve('lan', 'Welcome.md'), undefined, 'part of a name is not the name');
});

test('links into the past are the same whether the names were gone through ahead, only in part, or not at all', async () => {
  const paths = Array.from({ length: 30_000 }, (_, i) => `Folder ${i % 40}/Sub ${i % 7}/Note ${i % 9000}.md`);
  const whole = new PastLinks(paths);
  const ahead = new PastLinks(paths);
  await ahead.ready();
  const part = new PastLinks(paths);
  const going = part.ready();
  const asked = ['Note 5', 'Sub 3/Note 8999', 'Folder 39/Sub 6/Note 8999', 'Note 9000'];
  const found = asked.map((l) => whole.resolve(l, 'Folder 1/x.md'));
  assert.deepEqual(asked.map((l) => part.resolve(l, 'Folder 1/x.md')), found);
  assert.deepEqual(asked.map((l) => ahead.resolve(l, 'Folder 1/x.md')), found);
  await going;
  assert.deepEqual(asked.map((l) => part.resolve(l, 'Folder 1/x.md')), found);
  assert.ok(found[0]);
  assert.equal(found[3], undefined);
});

test('the files of a past time as folders: what is directly in each, by name with numbers in order', () => {
  const tree = folderTree(['b.md', 'A/2.md', 'A/10.md', 'A/Deep/x.md', 'a.md']);
  assert.deepEqual(tree.get(''), { folders: ['A'], files: ['a.md', 'b.md'] });
  assert.deepEqual(tree.get('A'), { folders: ['A/Deep'], files: ['A/2.md', 'A/10.md'] });
  assert.deepEqual(tree.get('A/Deep'), { folders: [], files: ['A/Deep/x.md'] });
  assert.deepEqual(folderTree([]).get(''), { folders: [], files: [] });
  assert.equal(tree.get('Nowhere'), undefined);
  // Names that sort as equal stay in the order they came in, however often the folder is asked for.
  const same = folderTree(['a/1.md', 'A.md', 'á.md', 'a.md', 'A/1.md']);
  assert.deepEqual(same.get(''), { folders: ['a', 'A'], files: same.get('')!.files });
  assert.deepEqual([...same.get('')!.files].sort(), ['A.md', 'a.md', 'á.md']);
  assert.equal(same.get(''), same.get(''));
});
