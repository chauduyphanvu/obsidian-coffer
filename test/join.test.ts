import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WrongPassphraseError } from '../src/core/crypto.ts';
import { NoVaultError, type SyncResult } from '../src/core/engine.ts';
import type { RemoteStore } from '../src/core/types.ts';
import { connectFailure, endNotice, linkFailure, linkFormProblem, lookFailure, newPassphraseBox, notSetUp, unfinishedBox } from '../src/plugin/joining.ts';
import { decodeSetupCode, defaultSettings, encodeSetupCode, passphraseProblem, shareWith, storageSettings, syncConfig, type StorageForm } from '../src/plugin/settings.ts';
import { joinCount, joinQuestion, lookBeforeJoining } from '../src/plugin/shares.ts';
import { connectError, describeFailure } from '../src/plugin/status.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { MemFS } from '../src/testing/memfs.ts';
import { Device } from './helpers.ts';

const PASSPHRASE = 'test passphrase';

/** A synced vault holding `files`, behind a store that notes every write asked of it from then on. */
async function synced(files: Record<string, string>) {
  const mem = new MemoryStore();
  const mac = new Device('mac', mem, { now: 1_800_000_000_000 });
  for (const [path, text] of Object.entries(files)) mac.fs.put(path, text);
  await mac.sync();
  return watched(mem);
}

function watched(mem: MemoryStore) {
  const writes: string[] = [];
  const store: RemoteStore = {
    get: (key, range) => mem.get(key, range),
    list: (prefix, after) => mem.list(prefix, after),
    put: (key, data, opts) => (writes.push(`put ${key}`), mem.put(key, data, opts)),
    delete: (key) => (writes.push(`delete ${key}`), mem.delete(key)),
  };
  return { mem, store, writes };
}

function vault(...paths: string[]): MemFS {
  const fs = new MemFS();
  for (const p of paths) fs.put(p, `text of ${p}`);
  return fs;
}

const config = (over = {}) => syncConfig({ ...defaultSettings(false), deviceName: 'phone', ...over }, '.obsidian', '.obsidian/plugins/coffer');

test('join: a vault whose files the synced one lacks is asked about, with both counted', async () => {
  const { store, writes } = await synced({ 'a.md': 'a', 'b.md': 'b', 'Folder/c.md': 'c', '.obsidian/app.json': '{}' });
  const count = await lookBeforeJoining(store, PASSPHRASE, vault('a.md', 'work.md', 'Work/plan.md'), config());
  assert.deepEqual(count, { there: 3, here: 3, missing: 2 });
  assert.deepEqual(writes, []);
});

test('join: nothing is asked when the synced vault has every file here, or there is none', async () => {
  const { store, writes } = await synced({ 'a.md': 'a', 'Folder/c.md': 'c' });
  assert.equal(await lookBeforeJoining(store, PASSPHRASE, vault('a.md', 'Folder/c.md'), config()), undefined);
  assert.equal(await lookBeforeJoining(store, PASSPHRASE, vault(), config()), undefined);
  assert.deepEqual(writes, []);
});

test('join: only files that would sync from here are counted, and never the settings a new vault has too', async () => {
  const { store } = await synced({ 'a.md': 'a' });
  const fs = vault('a.md', '.obsidian/app.json', '.obsidian/plugins/coffer/main.js', '.trash/old.md', 'Private/diary.md', 'Shared/list.md');
  fs.put('film.mov', new Uint8Array(3 << 20));
  const over = { exclude: 'Private/', maxFileSizeMB: 2, shares: [shareWith({ id: 's', folder: 'Shared' })] };
  assert.equal(await lookBeforeJoining(store, PASSPHRASE, fs, config(over)), undefined);
  assert.deepEqual(await lookBeforeJoining(store, PASSPHRASE, fs, config()), { there: 1, here: 4, missing: 3 });
});

test('join: a name typed on another system is the same file', async () => {
  const { store } = await synced({ ['Ghi chú.md'.normalize('NFC')]: 'a' });
  assert.equal(await lookBeforeJoining(store, PASSPHRASE, vault('Ghi chú.md'.normalize('NFD')), config()), undefined);
});

test('join: looking never makes a vault where there is none, whatever this device holds', async () => {
  for (const fs of [vault(), vault('a.md')]) {
    const { mem, store, writes } = watched(new MemoryStore());
    await assert.rejects(lookBeforeJoining(store, PASSPHRASE, fs, config()), NoVaultError);
    assert.deepEqual([writes, mem.objects.size], [[], 0]);
  }
});

test('join: a wrong passphrase is found by looking, also from an empty vault', async () => {
  const { store, writes } = await synced({ 'a.md': 'a' });
  for (const fs of [vault(), vault('b.md')]) await assert.rejects(lookBeforeJoining(store, 'another passphrase', fs, config()), WrongPassphraseError);
  assert.deepEqual(writes, []);
});

test('join: counts leave out what starts with a dot, at any depth', () => {
  assert.deepEqual(joinCount(['a.md', '.obsidian/app.json', 'Folder/.hidden/x.md'], ['.obsidian/hotkeys.json', 'b.md']), { there: 1, here: 1, missing: 1 });
  assert.deepEqual(joinCount([], []), { there: 0, here: 0, missing: 0 });
});

test('join: the question says how much is here, how much of it is new, and where it goes', () => {
  const text = (there: number, here: number, missing: number, receivesOnly = false) => joinQuestion('Work', { there, here, missing }, receivesOnly).text;
  assert.equal(text(2431, 312, 290), 'The synced vault holds 2,431 files. This vault, “Work”, holds 312, and 290 of them are not in it. Joining sends those to all your devices.');
  assert.equal(text(2431, 312, 1), 'The synced vault holds 2,431 files. This vault, “Work”, holds 312, and 1 of them is not in it. Joining sends it to all your devices.');
  assert.equal(text(1, 1, 1), 'The synced vault holds 1 file. This vault, “Work”, holds 1 file, which is not in it. Joining sends it to all your devices.');
  assert.equal(text(0, 3, 3), 'The synced vault holds no files yet. This vault, “Work”, holds 3, and none of them are in it. Joining sends them to all your devices.');
  const stays = "Joining brings the synced vault's files in here. What is only here stays on this device and is not sent, because this device only receives changes.";
  assert.equal(text(2431, 312, 290, true), `The synced vault holds 2,431 files. This vault, “Work”, holds 312, and 290 of them are not in it. ${stays}`);
  assert.equal(text(5, 1, 1, true), `The synced vault holds 5 files. This vault, “Work”, holds 1 file, which is not in it. ${stays}`);
});

test('join: the question offers a way out, and names in both only when there are some', () => {
  const ask = (here: number, missing: number, receivesOnly = false) => joinQuestion('Work', { there: 9, here, missing }, receivesOnly);
  for (const q of [ask(3, 2), ask(3, 3), ask(1, 1, true)]) assert.match(q.hint, /Nothing is deleted\. .*new, empty vault/);
  assert.match(ask(3, 2).hint, /same name/);
  assert.doesNotMatch(ask(3, 3).hint, /same name/);
  assert.deepEqual([ask(3, 3).join, ask(3, 3, true).join, ask(3, 1, true).join], ['Join and combine them', 'Join and keep them here', 'Join and keep it here']);
});

const form = (over: Partial<StorageForm> = {}): StorageForm => ({ location: '', bucket: '', prefix: '', user: '', region: '', pathStyle: true, ...over });
const noKeys = { access: '', secret: '', password: '' };

test('join: the box that is wrong in the storage form is the one its message is about', () => {
  const said = (provider: Parameters<typeof storageSettings>[0], f: StorageForm) => {
    try {
      storageSettings(provider, f);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };
  const cases: [Parameters<typeof storageSettings>[0], StorageForm, string, RegExp][] = [
    ['r2', form(), 'bucket', /bucket name/],
    ['r2', form({ bucket: 'b' }), 'location', /account ID/],
    ['aws', form({ bucket: 'b', location: 'nowhere' }), 'location', /region/],
    ['b2', form({ bucket: 'b', location: 'example.com' }), 'location', /endpoint/],
    ['webdav', form(), 'location', /folder address/],
    ['webdav', form({ location: 'dav.example.com' }), 'user', /user name/],
  ];
  for (const [provider, f, box, message] of cases) {
    assert.match(said(provider, f), message);
    assert.equal(unfinishedBox(provider, f, noKeys), box);
  }
  const s3 = form({ bucket: 'b', location: 's3.example.com' });
  assert.deepEqual([unfinishedBox('s3', s3, noKeys), unfinishedBox('s3', s3, { ...noKeys, access: 'k' })], ['access', 'secret']);
  assert.equal(unfinishedBox('webdav', form({ location: 'dav.example.com', user: 'me' }), noKeys), 'password');
});

test('join: a missing bucket is the bucket box; refused keys and no connection may be any of several', () => {
  const failure = (cause: string) => connectFailure(new Error(connectError(cause, 's3')));
  assert.equal(failure('S3 GET vault.json failed with HTTP 404 (NoSuchBucket)').box, 'bucket');
  assert.equal(failure('S3 GET vault.json failed with HTTP 403 (SignatureDoesNotMatch)').box, undefined);
  assert.equal(failure('net::ERR_INTERNET_DISCONNECTED').box, undefined);
  assert.match(failure('net::ERR_INTERNET_DISCONNECTED').text, /^Can't reach the storage/);
});

test('join: what is wrong with a new passphrase is said at the one of the two boxes it is about', () => {
  const box = (a: string, b: string) => newPassphraseBox(a, b, passphraseProblem(a, b));
  assert.deepEqual([box('', ''), box('short', 'short'), box('long enough to use', 'something else'), box('long enough to use', 'long enough to use')], ['passphrase', 'passphrase', 'repeat', undefined]);
  // Another trouble than the passphrase, as when a name is missing too.
  assert.equal(newPassphraseBox('long enough to use', 'long enough to use', 'Enter your name.'), undefined);
  assert.equal(newPassphraseBox('short', '', "Can't reach the storage."), undefined);
});

test('join: the link is looked at before the passphrase, and an invite to a shared folder is not one', async () => {
  const secrets: Record<string, string> = { ak: 'k', sk: 's', pp: PASSPHRASE };
  const s = { ...defaultSettings(false), endpoint: 'https://s3.example.com', bucket: 'b', accessKeySecret: 'ak', secretKeySecret: 'sk', passphraseSecret: 'pp' };
  const [link, invite] = await Promise.all([undefined, 'Family'].map((folder) => encodeSetupCode(s, (n) => secrets[n] ?? '', folder, 1000)));
  assert.equal(linkFormProblem('', '')?.box, 'link');
  assert.equal(linkFormProblem(link, '')?.box, 'passphrase');
  assert.equal(linkFormProblem(link, PASSPHRASE), undefined);
  assert.equal(linkFormProblem(invite, PASSPHRASE)?.box, 'link');
  assert.match(linkFormProblem(invite, PASSPHRASE)!.text, /invite link to a shared folder/);

  const failure = (code: string, passphrase: string) => decodeSetupCode(code, passphrase, 'Work').then(() => assert.fail('it opened'), linkFailure);
  assert.equal((await failure(link, 'not this one')).box, 'passphrase');
  assert.equal((await failure('coffer2.zzz', PASSPHRASE)).box, 'link');
  assert.match((await failure('coffer2.zzz', PASSPHRASE)).text, /not a valid or complete setup link/);
});

test('join: a link that opens but not the vault is older than its passphrase; keys typed in ask for the passphrase again', () => {
  const wrong = new WrongPassphraseError();
  assert.equal(lookFailure(wrong, true, 's3', false).box, 'link');
  assert.match(lookFailure(wrong, true, 's3', false).text, /changed after this setup link was made/);
  assert.equal(lookFailure(wrong, false, 's3', false).box, 'passphrase');
  assert.match(lookFailure(new NoVaultError(), true, 's3', false).text, /holds no synced vault/);
  const refused = new Error('S3 GET vault.json failed with HTTP 403 (AccessDenied)');
  assert.deepEqual(lookFailure(refused, true, 's3', true), { text: connectError(refused.message, 's3', false) });
});

const result = (over: Partial<SyncResult>): SyncResult => ({
  pushed: 0, pulled: 0, deletedLocal: 0, deletedRemote: 0, merged: 0, conflictCopies: [], skipped: 0, tooLarge: [], deferred: [], unsent: [], arrived: [], errors: [], commits: 0, rounds: 0, ...over,
});

test('join: a first sync that ends with its window closed says how, once', () => {
  const done = { result: result({ pulled: 8900 }) };
  assert.deepEqual(endNotice(done, [], false), { title: 'This vault is in sync: 8,900 received.', detail: '' });
  assert.deepEqual(endNotice(done, [], true), { title: 'This vault is in sync: 8,900 received.', detail: 'Tap for the setup link for your next device.' });

  // The sync announces a new problem itself, but not one it announced before, nor storage out of reach.
  const refused = describeFailure(new Error('HTTP 403 (AccessDenied)'));
  assert.equal(endNotice({ problem: refused }, [], true), undefined);
  assert.deepEqual(endNotice({ problem: refused }, [refused], true), { title: refused.title, detail: refused.detail });
  const offline = describeFailure(new Error('net::ERR_INTERNET_DISCONNECTED'));
  assert.deepEqual(endNotice({ problem: offline }, [], true), { title: "Can't reach the storage", detail: offline.detail });
});

test('join: settings that could not be kept with the window closed are told, with the way back', () => {
  assert.deepEqual(notSetUp(new Error('No space left on this device')), { title: 'Setup did not finish', detail: 'No space left on this device\nTap to go back to setup.' });
});
