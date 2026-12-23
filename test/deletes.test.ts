import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Arrival } from '../src/core/engine.ts';
import { deletedBy, deletesIn, folderCounts, type Deletes } from '../src/plugin/deletes.ts';
import { momentLabel } from '../src/plugin/restore.ts';
import { shareWith } from '../src/plugin/settings.ts';

const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).getTime();
const NOW = at(11, 14, 40);
const many = (folder: string, n: number) => Array.from({ length: n }, (_, i) => `${folder}n${i}.md`);
const commit = (device: string, time: number, o: Partial<Arrival> = {}): Arrival => ({ seq: 1, time, device, paths: [], ...o });

test('files to delete are counted per folder, the biggest first and the rest together', () => {
  assert.equal(folderCounts([...many('Daily/', 24), ...many('Archive/2019/', 1000), ...many('Archive/', 180)]), 'Archive: 1,180, Daily: 24');
  assert.equal(folderCounts([...many('', 3), ...many('B/', 2), ...many('A/', 2)]), 'Not in a folder: 3, A: 2, B: 2');
  const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].flatMap((f, i) => many(`${f}/`, 10 - i));
  assert.equal(folderCounts(seven), 'a: 10, b: 9, c: 8, d: 7, e: 6, 2 other folders: 9');
  assert.equal(folderCounts(seven.filter((p) => !p.startsWith('g/'))), 'a: 10, b: 9, c: 8, d: 7, e: 6, f: 5', 'one more is named, not counted');
  assert.equal(folderCounts([]), '');
});

test('in a shared folder the folders under it are told apart, by their path in the vault', () => {
  const paths = [...many('Shared/Family/Recipes/', 4), ...many('Shared/Family/', 2)];
  assert.equal(folderCounts(paths, 'Shared/Family'), 'Shared/Family/Recipes: 4, Shared/Family: 2');
});

test('thousands of files are grouped quickly', () => {
  const paths = Array.from({ length: 50_000 }, (_, i) => `f${i % 700}/sub/n${i}.md`);
  const from = performance.now();
  assert.match(folderCounts(paths), /^f0: 72, .*, 695 other folders: 49,640$/);
  assert.ok(performance.now() - from < 1000);
});

test('who deleted the files is said with when, once for all of them or with how many', () => {
  const by = (who: string, time: number, n: number): Deletes['here'] => many('', n).map((path) => ({ path, by: { who, time } }));
  const mac = by('on MacBook Pro', at(11, 14, 2), 1180);
  assert.equal(deletedBy(mac, NOW), `Deleted on MacBook Pro ${momentLabel(at(11, 14, 2), NOW)}`);
  assert.match(deletedBy(mac, NOW), /^Deleted on MacBook Pro today at /);
  assert.equal(deletedBy([...mac, ...by('on MacBook Pro', at(11, 9, 0), 5)], NOW), `Deleted on MacBook Pro, the last ${momentLabel(at(11, 14, 2), NOW)}`);
  assert.equal(
    deletedBy([...by('by Lan', at(10, 9, 10), 24), ...mac], NOW),
    `1,180 deleted on MacBook Pro ${momentLabel(at(11, 14, 2), NOW)}; 24 by Lan ${momentLabel(at(10, 9, 10), NOW)}`,
  );
  assert.equal(deletedBy([...mac, { path: 'x.md' }], NOW), `1,180 deleted on MacBook Pro ${momentLabel(at(11, 14, 2), NOW)}`, 'not said of a file it is not known of');
  assert.equal(deletedBy([{ path: 'x.md' }], NOW), '');
  assert.equal(deletedBy([], NOW), '');
  const four = ['a', 'b', 'c', 'd'].flatMap((d, i) => by(`on ${d}`, at(11, 9, 0), 9 - i));
  assert.match(deletedBy(four, NOW), /^9 deleted on a .*; 8 on b .*; 7 on c .*; 6 elsewhere$/);
});

test('a shared folder names vault paths and members; this device\'s own member is told by the device', () => {
  const share = shareWith({ id: 'w', folder: 'Shared/Family' });
  const files = {
    here: [
      { path: 'b.md', by: commit('Lan phone', 5, { signer: 'lan', name: 'Lan' }) },
      { path: 'a.md', by: commit('iPad', 6, { signer: 'me', name: 'Vu' }) },
      { path: 'c.md', by: commit('old laptop', 7, { signer: 'gone' }) },
      { path: 'd.md' },
    ],
    there: ['z.md', 'y.md'],
  };
  assert.deepEqual(deletesIn(share, files, 'me'), {
    here: [
      { path: 'Shared/Family/a.md', by: { who: 'on iPad', time: 6 } },
      { path: 'Shared/Family/b.md', by: { who: 'by Lan', time: 5 } },
      { path: 'Shared/Family/c.md', by: { who: 'by old laptop', time: 7 } },
      { path: 'Shared/Family/d.md' },
    ],
    there: ['Shared/Family/y.md', 'Shared/Family/z.md'],
  });
  assert.deepEqual(deletesIn(undefined, { here: [{ path: 'a.md', by: commit('iPhone', 5) }], there: [] }), { here: [{ path: 'a.md', by: { who: 'on iPhone', time: 5 } }], there: [] });
});
