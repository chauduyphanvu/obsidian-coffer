// What Coffer adds to the menu of a file or folder, and which paths get anything at all.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shareConfig, syncConfig, defaultSettings, shareWith, type Settings, type Share } from '../src/plugin/settings.ts';
import { menuEntries } from '../src/plugin/filemenu.ts';
import { keepOut } from '../src/plugin/restore.ts';
import { syncedPaths } from '../src/plugin/shares.ts';

const COPY = 'Home/Groceries (conflict iPhone 20261222-091400).md';

const titles = (path: string, over: { folder?: boolean; syncs?: boolean } = {}, files: string[] = []) =>
  menuEntries({ path, folder: false, syncs: true, ...over }, (p) => files.includes(p)).map((e) => e.title);

test('an ordinary file gets exactly one entry, its version history', () => {
  assert.deepEqual(titles('Home/Groceries.md', {}, ['Home/Groceries.md']), ['Version history in Coffer']);
  assert.deepEqual(titles('Photo.png'), ['Version history in Coffer']);
});

test('a conflict copy is offered for settling first, while the file it was made from is there', () => {
  assert.deepEqual(titles(COPY, {}, [COPY, 'Home/Groceries.md']), ['Compare the two versions and choose', 'Version history in Coffer']);
  assert.deepEqual(titles(COPY, {}, [COPY]), ['Version history in Coffer']);
});

test('a folder can be restored, or have its deleted files looked for, also when it is named like a conflict copy', () => {
  const both = ['Restore this folder to an earlier time', 'Restore deleted files from here'];
  assert.deepEqual(titles('Home', { folder: true }), both);
  assert.deepEqual(titles('Home (conflict iPhone 20261222-091400)', { folder: true }, ['Home']), both);
});

test('what does not sync gets nothing', () => {
  for (const folder of [false, true]) assert.deepEqual(titles(COPY, { folder, syncs: false }, ['Home/Groceries.md']), []);
});

test('every entry has an icon', () => {
  const all = [...menuEntries({ path: COPY, folder: false, syncs: true }, () => true), ...menuEntries({ path: 'Home', folder: true, syncs: true }, () => true)];
  assert.equal(new Set(all.map((e) => e.does)).size, 4);
  for (const e of all) assert.ok(e.icon, e.title);
});

const KEYS: Record<string, string> = { ak: 'AKID', sk: 'SECRET', pp: 'vault pass' };
const storage = { endpoint: 'https://s3.example.com', bucket: 'b', prefix: 'v', accessKeySecret: 'ak', secretKeySecret: 'sk', passphraseSecret: 'pp' };

function syncs(over: Partial<Settings> = {}) {
  const s: Settings = { ...defaultSettings(false), ...storage, ...over };
  let asked = 0;
  const keptOut = (share?: Share) => {
    asked++;
    return share ? keepOut(shareConfig(s, share, '.obsidian').exclude, []) : keepOut(syncConfig(s, '.obsidian', '.obsidian/plugins/coffer').exclude, ['.obsidian/plugins/coffer']);
  };
  return { is: syncedPaths(s, (name) => KEYS[name] ?? '', keptOut), asked: () => asked };
}

test('before setup nothing syncs', () => {
  const { is } = syncs({ passphraseSecret: '' });
  assert.equal(is('Groceries.md'), false);
  assert.equal(is('Home', true), false);
});

test('left-out files and folders do not sync, and everything else in the vault does', () => {
  const { is, asked } = syncs({ exclude: 'Private/\n*.tmp' });
  assert.deepEqual(['Groceries.md', 'Private/Diary.md', 'Home/x.tmp', 'Private.md'].map((p) => is(p)), [true, false, false, true]);
  assert.deepEqual(['/', 'Home', 'Private', 'Private/2026'].map((p) => is(p, true)), [true, true, false, false]);
  assert.equal(asked(), 1, 'what is left out is worked out once, however many files are asked about');
});

test('a file in a shared folder goes by that folder: whether it can be reached, and what it leaves out', () => {
  const share = (over: Partial<Share> & Pick<Share, 'id' | 'folder'>) => shareWith({ ...storage, ...over });
  const { is } = syncs({
    exclude: '*.tmp',
    shares: [share({ id: 'a', folder: 'Family', prefix: 'f' }), share({ id: 'b', folder: 'Work', prefix: 'w', missing: true }), share({ id: 'c', folder: 'Club', prefix: 'c', secretKeySecret: 'gone' })],
  });
  assert.deepEqual([is('Family', true), is('Family/Trips', true), is('Family/Plan.md'), is('Family/x.tmp')], [true, true, true, false]);
  assert.deepEqual([is('Work', true), is('Work/Plan.md'), is('Club', true), is('Club/Plan.md')], [false, false, false, false]);
});
