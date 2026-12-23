import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { WrongPassphraseError } from '../src/core/crypto.ts';
import { BranchClosedError, HistoryError, NoVaultError, PassphraseUnknownError, RemovedError, SafetyError, StorageGoneError, UnverifiedError } from '../src/core/engine.ts';
import { MissingFolderError } from '../src/core/scopedfs.ts';
import { OtherSenderError, VaultNotListedError } from '../src/plugin/byproperty.ts';
import { Journal, fileTag, reasonOf, reportText, runOf, type Facts, type Run } from '../src/plugin/report.ts';
import { defaultSettings, shareWith, type Settings } from '../src/plugin/settings.ts';
import { describeFailure, inShare, keysMissingProblem, lostProblems, missingProblem, resultProblems, type Problem } from '../src/plugin/status.ts';
import { rng } from '../src/testing/netsim.ts';

const T0 = new Date(2026, 11, 22, 14, 2).getTime();
const MIN = 60_000;
const OTHER = 'another error, whose words are left out';

const facts = (over: Partial<Facts> = {}): Facts => ({
  now: T0,
  coffer: '0.13.1',
  obsidian: '1.13.2',
  platform: 'macOS',
  configured: true,
  settings: { ...defaultSettings(false), endpoint: 'https://s3.test', bucket: 'b', lastSuccess: T0 - MIN },
  here: { files: 2431, bytes: 1_200_000_000 },
  there: { files: 2500, bytes: 1_300_000_000 },
  others: 2,
  problems: [],
  ...over,
});

const NONE = { sent: 0, received: 0, deletedHere: 0, deletedThere: 0, merged: 0, copies: 0, errors: [] as { path: string; message: string }[] };
const at = (minutes: number, why: Run['why'] = 'edit', place = '') => ({ at: T0 + minutes * MIN, why, ms: 800, place });
const failed = (minutes: number, e: unknown, why: Run['why'] = 'retry', place = '') => runOf(at(minutes, why, place), { problem: describeFailure(e), error: e });

const journalOf = (...runs: Run[]) => {
  const j = new Journal();
  for (const r of runs) j.add(r);
  return j;
};
const syncs = (text: string) => text.slice(text.indexOf('Last syncs, newest first\n') + 'Last syncs, newest first\n'.length).split('\n').map((l) => l.trim());

test('a report says what a person would otherwise retype: versions, storage, counts, settings, problems and the last syncs, newest first', () => {
  const settings: Settings = {
    ...facts().settings,
    endpoint: 'https://acc.r2.cloudflarestorage.com',
    exclude: 'Private/\n\n*.tmp\n',
    deferAboveMB: 50,
    viewDays: 14,
    viewPins: 'Work\n',
    retentionDays: 1500,
    shares: [
      shareWith({ id: 's1', folder: 'Family', role: 'owner', memberKeysSecret: 'k', storageType: 'webdav', webdavUrl: 'https://dav.test' }),
      shareWith({ id: 's2', folder: 'Blog', followUrl: 'https://pub.test/x', readOnly: true }),
      shareWith({ id: 's3', folder: 'Old', missing: true }),
    ],
  };
  const text = reportText(
    facts({ settings, problems: [describeFailure(new Error('S3 PUT failed with HTTP 403 (AccessDenied)')), inShare(missingProblem('Old'), settings.shares[2])] }),
    journalOf(runOf(at(-20, 'start'), { ...NONE, sent: 3, received: 1200 }), runOf(at(-10, 'edit', 's1'), { ...NONE, merged: 1 }), failed(-5, new Error('net::ERR_INTERNET_DISCONNECTED'), 'edit')),
  );
  const has = (line: string) => assert.ok(text.split('\n').includes(line), `${line}\n--\n${text}`);
  has('Coffer report, 2026-12-22 14:02');
  has('Coffer 0.13.1, Obsidian 1.13.2, macOS');
  has('Storage: Cloudflare R2');
  has('Files here, without the settings folder: 2,431 files, 1.2 GB');
  has('Files in storage at the last sync: 2,500 files, 1.3 GB');
  has('Other devices: 2');
  has('Last sync that finished: 2026-12-22 14:01');
  has('Shared folders: 3');
  has("  Shared folder 1: with members, this is the owner's device, WebDAV");
  has('  Shared folder 2: followed with a link, set to only receive');
  has('  Shared folder 3: opened with a passphrase, other S3 storage, its folder is missing here');
  has('  vault: access, HTTP 403, AccessDenied');
  has('  shared folder 3: missing-folder');
  has('  Patterns left out: 2');
  has('  Keep earlier versions: 1,500 days');
  has('  Keep those here while in use: 14 days, always in 1 folder');
  assert.deepEqual(syncs(text), [
    '2026-12-22 13:57  vault: after a change here, 0.8 s, stopped: offline, net::ERR_INTERNET_DISCONNECTED',
    '2026-12-22 13:52  shared folder 1: after a change here, 0.8 s, 1 merged',
    '2026-12-22 13:42  vault: when Obsidian started, 0.8 s, 3 sent, 1,200 received',
  ]);
  const bare = reportText(facts({ configured: false, there: undefined, others: undefined, settings: defaultSettings(true), platform: 'iOS' }), new Journal());
  assert.match(bare, /iPhone or iPad\nSync is not set up on this device\.\n/);
  assert.match(bare, /Problems now\n {2}None\n/);
  assert.match(bare, /Last syncs, newest first\n {2}None$/);
  assert.ok(!bare.includes('Storage:'));
});

test('an error comes down to what is known of it: its class, a status, a code, and nothing when it is not known', () => {
  const cases: [unknown, string[]][] = [
    [new WrongPassphraseError(), ['wrong passphrase']],
    [new StorageGoneError(), ['the key file, vault.json, is missing from storage']],
    [new NoVaultError(), ['storage holds no vault, and this device only receives']],
    [new HistoryError('Remote commit 4 is not the one this device saw: the log was tampered with or forked'), ['the history in storage is not the one this device saw']],
    [new SafetyError(30, 2), ['stopped before deleting many files']],
    [new RemovedError(), ['this device was removed from the shared folder']],
    [new UnverifiedError(3, 'it is not signed'), ['a change in storage that no member who may write made']],
    [new BranchClosedError('Divorce'), ['the branch was closed on another device']],
    [new PassphraseUnknownError(new Error('net::ERR_CONNECTION_RESET')), ['not known whether storage took the new passphrase', 'net::ERR_CONNECTION_RESET']],
    [new MissingFolderError('Divorce'), ['the shared folder is missing from this vault']],
    [new VaultNotListedError(), ['the list of files here is empty, so nothing was sent']],
    [new OtherSenderError('Maria'), ['another device also sends these notes']],
    [new Error('S3 PUT log/000000000003 failed with HTTP 403 (AccessDenied)'), ['HTTP 403', 'AccessDenied']],
    [new Error('S3 GET failed with HTTP 403 (MariaDenied)'), ['HTTP 403']],
    [new Error('WebDAV refused the login or the folder (HTTP 401)'), ['the storage refused the login', 'HTTP 401']],
    [new Error('WebDAV PUT failed with HTTP 507'), ['HTTP 507']],
    [new Error('failed with HTTP 777'), [OTHER]],
    [new Error('net::ERR_NAME_NOT_RESOLVED'), ['net::ERR_NAME_NOT_RESOLVED']],
    [new Error('net::ERR_MARIA'), [OTHER]],
    [new Error('The request timed out.'), ['timed out']],
    [new Error('The Internet connection appears to be offline.'), ['offline']],
    [new Error('Unable to resolve host "secret.example.com": No address associated with hostname'), ['offline']],
    [new Error('Failed to connect to secret.example.com/10.0.0.7:443'), ['the server could not be reached']],
    [new Error("ENOENT: no such file or directory, open '/Users/maria/Divorce.md'"), ['ENOENT']],
    [new Error('Remote data failed authentication (pack/abc): corrupted or tampered with'), ['data in storage does not open with this key']],
    [new Error('Remote log has a gap before commit 12'), ['the history in storage has a gap']],
    [new Error('Name differs only by case from "Divorce.md"'), ['a name that differs only by upper and lower case']],
    [new TypeError("Cannot read properties of undefined (reading 'Divorce')"), ['a TypeError in the program']],
    ['Skipped snapshot 4: S3 GET failed with HTTP 503 (SlowDown)', ['skipped a snapshot', 'HTTP 503', 'SlowDown']],
    ["This device's sync state could not be read (Unexpected token M in JSON at position 3); carrying on from storage as it is", ['the sync state on this device could not be read, so it started from storage as it is']],
    [new Error('Maria said no'), [OTHER]],
    [undefined, [OTHER]],
    [{ maria: 1 }, [OTHER]],
  ];
  for (const [e, want] of cases) assert.deepEqual(reasonOf(e), want, String(e));
});

test('a file is a number, the same wherever it comes up in one report, with an ending only when many files have it', () => {
  const problems = resultProblems({ errors: [{ path: 'Private/Divorce.md', message: 'x' }, { path: 'Maria.mariasecret', message: 'x' }], tooLarge: ['Film.MP4'], unsent: [] }, ['Private/Divorce.md'], 500);
  const j = journalOf(
    runOf(at(-9), { ...NONE, errors: [{ path: 'Maria.mariasecret', message: 'S3 PUT failed with HTTP 500' }, { path: 'New.pdf', message: 'EBUSY: Maria' }] }),
    runOf(at(-1), { ...NONE, sent: 1, errors: [{ path: 'Private/Divorce.md', message: 'Maria' }] }),
  );
  const text = reportText(facts({ problems }), j);
  assert.match(text, /failed-files, 2 files \(file 1\.md, file 2\)\n/);
  assert.match(text, /too-large, 1 file \(file 3\.mp4\)\n/);
  assert.match(text, /conflicts, 1 file \(file 1\.md\)\n/);
  assert.deepEqual(syncs(text), [
    '2026-12-22 14:01  vault: after a change here, 0.8 s, 1 sent, 1 could not sync',
    `file 1.md: ${OTHER}`,
    '2026-12-22 13:53  vault: after a change here, 0.8 s, 2 could not sync',
    'file 2: HTTP 500',
    'file 4.pdf: EBUSY',
  ]);
  assert.equal(fileTag('Café.md'.normalize('NFC')), fileTag('Café.md'.normalize('NFD')), 'one file in either Unicode form');
  const many = resultProblems({ errors: [], tooLarge: Array.from({ length: 1207 }, (_, i) => `f${i}.png`), unsent: [] }, [], 500);
  assert.match(reportText(facts({ problems: many }), new Journal()), /1,207 files \(file 1\.png, file 2\.png, file 3\.png, file 4\.png, file 5\.png and 1,202 more\)/);
});

test('timer runs that found nothing are one line, and so is a failure tried again, each in its own place; a sync that was asked for never is', () => {
  const j = new Journal();
  const add = (r: Run) => j.add(r);
  assert.equal(add(runOf(at(0, 'edit'), { ...NONE, sent: 1 })), true, 'worth saving');
  for (let i = 0; i < 12; i++) {
    assert.equal(add(runOf(at(i * 5, i % 2 ? 'poll' : 'timer'), NONE)), false, 'nothing worth saving');
    add(runOf(at(i * 5, 'timer', 's1'), NONE));
  }
  assert.deepEqual(syncs(reportText(facts({ settings: { ...facts().settings, shares: [shareWith({ id: 's1', folder: 'F' })] } }), j)), [
    '2026-12-22 14:02 to 14:57  shared folder 1: 12 checks, nothing new',
    '2026-12-22 14:02 to 14:57  vault: 12 checks, nothing new',
    '2026-12-22 14:02  vault: after a change here, 0.8 s, 1 sent',
  ]);
  add(runOf(at(70, 'manual'), NONE));
  add(runOf(at(71, 'manual'), NONE));
  assert.equal(add(failed(72, new Error('net::ERR_FAILED'), 'edit')), true);
  for (let i = 0; i < 40; i++) assert.equal(add(failed(73 + i * 30, new Error('net::ERR_FAILED'))), false);
  add(failed(2000, new Error('S3 GET failed with HTTP 503')));
  assert.deepEqual(syncs(reportText(facts(), j)).slice(0, 5), [
    '2026-12-23 23:22  vault: tried again, 0.8 s, stopped: offline, HTTP 503',
    '2026-12-22 15:14 to 2026-12-23 10:45  vault: 41 tries, stopped: offline, net::ERR_FAILED',
    '2026-12-22 15:13  vault: asked for, 0.8 s, nothing new',
    '2026-12-22 15:12  vault: asked for, 0.8 s, nothing new',
    '2026-12-22 14:02 to 14:57  a shared folder that is no longer here: 12 checks, nothing new',
  ]);
  add(runOf(at(2001, 'timer'), NONE, [reasonOf('Skipped snapshot 3: Maria')]));
  assert.deepEqual(syncs(reportText(facts(), j)).slice(0, 2), ['2026-12-23 23:23  vault: by the timer, 0.8 s, nothing new', 'log: skipped a snapshot']);
});

test('the journal keeps the last 100 syncs, comes back as it was after a restart, and is started again when it is damaged', () => {
  const j = new Journal();
  for (let i = 0; i < 250; i++) j.add(runOf(at(i), { ...NONE, sent: i + 1 }));
  assert.equal(j.newestFirst().length, 100);
  assert.deepEqual([j.newestFirst()[0].did, j.newestFirst()[99].did], [{ sent: 250 }, { sent: 151 }]);
  j.add(failed(300, new Error('EPERM: Maria')));
  j.add(runOf(at(301, 'timer'), NONE));
  j.add(runOf(at(302, 'timer'), NONE));
  const saved = j.serialize();
  assert.ok(!/Maria/.test(saved), 'cleaned before it is kept');
  assert.deepEqual(Journal.parse(saved).newestFirst(), j.newestFirst());
  assert.equal(reportText(facts(), Journal.parse(saved)), reportText(facts(), j));
  for (const damaged of [null, '', saved.slice(0, 200), '{}', 'null', '[1,null,"x",{}]', '"[]"']) {
    const fresh = Journal.parse(damaged);
    assert.deepEqual(fresh.newestFirst(), [], String(damaged));
    assert.equal(fresh.add(runOf(at(0), { ...NONE, sent: 1 })), true);
  }
});

const SECRETS = {
  path: 'Zebrafish/Quokka diary.md',
  folder: 'Wombatfolder',
  vault: 'Numbatvault',
  device: 'Maria-Okapi-phone',
  person: 'Mariatheresia',
  host: 'tapir77host.example.org',
  address: 'https://9f8e7d6c5b4a39281706.r2.cloudflarestorage.com',
  bucket: 'ocelot-bucket-88',
  prefix: 'gharial-prefix',
  region: 'narwhal-9',
  user: 'axolotluser',
  keyId: 'AKIAIOSFODNN7EXAMPLE',
  key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  passphrase: 'correct horse battery staple',
  vaultId: 'c0ffee1234567890deadbeef',
  account: '918273645546',
  link: 'obsidian://coffer?setup=coffer2.AAkzyxwvut',
};
const secrets = Object.values(SECRETS);
/** Every run of letters and digits in a secret that says something by itself. */
const PIECES = [...new Set(secrets.flatMap((s) => s.split(/[^A-Za-z0-9]+/)))].filter((p) => p.length >= 5 && !['https', 'cloudflarestorage', 'example', 'coffer', 'obsidian'].includes(p.toLowerCase()));

/** All the words a report may be made of: those of report.ts itself, and the units of a size. */
const VOCABULARY = new Set([...(readFileSync(new URL('../src/plugin/report.ts', import.meta.url), 'utf8').match(/[A-Za-z_]+/g) ?? []), 'KB', 'MB', 'GB', 'TB', 'byte', 'bytes']);

function assertClean(text: string, what: string): void {
  const flat = text.toLowerCase();
  const digits = text.replace(/[,. ]/g, '');
  for (const p of PIECES) assert.ok(!flat.includes(p.toLowerCase()) && !(/^\d+$/.test(p) && digits.includes(p)), `“${p}” came out through ${what}:\n${text}`);
  // Whatever went in, only words that stand in the module itself, numbers and plain punctuation come out.
  for (const word of text.match(/[A-Za-z_]+/g) ?? []) assert.ok(VOCABULARY.has(word), `“${word}” came out through ${what}:\n${text}`);
  assert.match(text, /^[\w\s.,:;()'’-]*$/, what);
}

/** Every text of `v`, however deep, replaced by `s`; keys, numbers and switches stay. */
const poisoned = <T>(v: T, s: string): T =>
  (typeof v === 'string' ? s : Array.isArray(v) ? (v.length ? v.map((x) => poisoned(x, s)) : [s]) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, poisoned(x, s)])) : v) as T;

/** Every way a text can reach a report, each with `s` in it. */
function through(s: string): [string, string][] {
  const messages = [
    s, `S3 PUT ${s} failed with HTTP 403 (${s})`, `S3 GET ${s} failed with HTTP ${s}`, `net::ERR_${s}`, `ENOENT: no such file or directory, open '${s}'`, `Name differs only by case from "${s}"`,
    `Failed to connect to ${s}`, `Skipped snapshot 3: ${s}`, `This device's sync state could not be read (${s}); carrying on from storage as it is`, `“${s}” only sends: “${s}” was not removed from this vault through it`,
    `This vault and the shared folder “${s}” are set to the same storage location. Change it.`, `The vault key file, vault.json, is missing from storage, ${s}`, `${s}\nHTTP 500\n${s}`,
  ];
  const errors: unknown[] = [
    ...messages.map((m) => new Error(m)), ...messages, new TypeError(s), Object.assign(new Error(s), { name: s }), new MissingFolderError(s), new BranchClosedError(s), new OtherSenderError(s),
    new HistoryError(s), new UnverifiedError(1, s), new StorageGoneError(s), new PassphraseUnknownError(new Error(s)), new SafetyError(3, 4, { here: [s], there: [s] } as never), { [s]: s, toString: () => s },
  ];
  const share = { ...shareWith({ id: 'x1', folder: s }), ...poisoned(shareWith({ id: 'x1', folder: s, role: 'owner', memberKeysSecret: 'k' }), s), id: 'x1' };
  const settings: Settings = { ...facts().settings, shares: [share] };
  const problems: Problem[] = [
    ...errors.map((e) => describeFailure(e)), ...errors.map((e) => describeFailure(e, { owner: false, ownerName: s }, true)), ...errors.map((e) => inShare(describeFailure(e), share)),
    missingProblem(s), keysMissingProblem(share), ...lostProblems({ current: [s], earlier: [s] }), ...resultProblems({ errors: [{ path: s, message: s }], tooLarge: [s], unsent: [s] }, [s], 500, s, s),
    { id: s, severity: 'critical', title: s, detail: s, files: [s], deletes: { here: [s], there: [s] } as never }, { id: `share:${s}:${s}`, severity: 'warning', title: s, detail: s, share: s },
  ];
  const good: Run = { ...runOf(at(0), { ...NONE, sent: 2, errors: [{ path: 'a.md', message: 'HTTP 500' }] }, [['skipped a snapshot']]), problem: { kind: 'offline', reason: ['offline'] }, times: 3, until: T0 };
  const edited: unknown[] = [
    ...Object.keys(good).map((k) => ({ ...good, [k]: s })), poisoned(good, s), { ...good, problem: { kind: s, reason: [s, 'offline'] }, log: [[s]], files: [{ tag: `0123abcd.${s}`, reason: [s] }, { tag: s }] },
    { ...good, did: { ...good.did, [s]: 4, sent: s } }, { ...good, [s]: s }, { ...good, why: 'constructor' }, { at: T0, ms: 1, place: s, why: 'constructor' }, { at: T0, ms: 1, place: s, why: s }, { ...good, problem: { kind: '__proto__', reason: ['toString'] } },
  ];
  const report = (f: Partial<Facts>, j = new Journal()) => reportText(facts(f), j);
  return [
    ['an error', report({}, journalOf(...errors.map((e, i) => failed(i * 9, e, 'manual')), ...errors.map((e, i) => runOf(at(i, 'manual', s), { problem: describeFailure(e), error: e }))))],
    ['an error of a file', report({}, journalOf(...errors.map((e, i) => runOf(at(i), { ...NONE, errors: [{ path: s, message: String(e instanceof Error ? e.message : e) }] }))))],
    ['a log line', report({}, journalOf(...messages.map((m, i) => runOf(at(i), NONE, [reasonOf(m), [m]]))))],
    ['a problem', report({ settings, problems })],
    ['a setting', report({ settings: { ...poisoned(settings, s), shares: [share, poisoned(share, s)] } })],
    ['a setting of the wrong kind', report({ settings: { ...settings, ...Object.fromEntries(Object.entries(settings).filter(([, v]) => typeof v !== 'object').map(([k]) => [k, s])) } as Settings })],
    ['the versions and the platform', report({ coffer: s, obsidian: s, platform: s, configured: false })],
    ['a journal edited by hand', report({}, Journal.parse(JSON.stringify(edited)))],
    ['a journal file holding something else', report({}, Journal.parse(s))],
  ];
}

test('nothing private comes out of a report, through any way in: errors, files, log lines, problems, settings, versions, or a journal edited by hand', () => {
  for (const secret of [...secrets, secrets.join(' ')]) for (const [what, text] of through(secret)) assertClean(text, what);
});

test('nothing but words of its own comes out of a report, whatever random text goes in', () => {
  const r = rng(20261222);
  const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)];
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ._-/\\:;()[]{}<>"\'“”|#%$\n\té日ñ\u0301\u202e😀'.split('');
  const shapes = ['HTTP ', 'net::ERR_', '<Code>', 'share:x1:', 'failed:', 'file 1.', 'https://', '": "', '.md', '(AccessDenied', 'EACCES', '\n  vault: ', '\\u0000', '__proto__', '${', '2026-12-22 14:02  '];
  for (let n = 0; n < 150; n++) {
    const s = Array.from({ length: 1 + Math.floor(r() * 24) }, () => (r() < 0.12 ? pick(shapes) : pick(letters))).join('');
    for (const [what, text] of through(s)) {
      for (const word of text.match(/[\p{L}_]+/gu) ?? []) assert.ok(VOCABULARY.has(word), `“${word}” came out through ${what}, given ${JSON.stringify(s)}:\n${text}`);
      assert.match(text, /^[\w\s.,:;()'’-]*$/, `${what}, given ${JSON.stringify(s)}`);
    }
  }
});
