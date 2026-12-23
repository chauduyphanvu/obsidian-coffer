import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Repo } from '../src/core/repo.ts';
import { LocalState } from '../src/core/state.ts';
import { listActivity, operationAt, type Activity, type Operation } from '../src/core/timeline.ts';
import { sameContent, type Change, type Commit, type Entry } from '../src/core/types.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { SimStore, rng } from '../src/testing/netsim.ts';
import {
  ActivityPages, FEW_ROWS, activityRows, arrivalLine, memberEvents, memberName, newAbove, operationRows, recentArrivals, savedBy, settingsLine, spanLabel, whoLabel,
  type OperationRow, type Self,
} from '../src/plugin/activity.ts';
import { timeLabel } from '../src/plugin/restore.ts';
import type { Member, MemberChange } from '../src/core/members.ts';
import type { Arrival } from '../src/core/engine.ts';
import { Device, TEST_CONFIG, memberShare } from './helpers.ts';

const files = (a: Activity) => [a.seq, a.device, a.added, a.changed, a.deleted];

/** What each commit did, the slow obvious way: the vault before and after it, by replaying the log. */
async function truth(repo: Repo, last: number): Promise<Map<number, [string[], string[], string[]]>> {
  const out = new Map<number, [string[], string[], string[]]>();
  const st = new LocalState();
  for (let seq = 1; seq <= last; seq++) {
    const c = (await repo.readCommit(seq))!;
    const before = new Map<string, Entry>(st.remote);
    st.apply(c);
    if (c.moved) continue;
    const added: string[] = [];
    const changed: string[] = [];
    const deleted: string[] = [];
    for (const { path, entry } of c.changes) {
      const was = before.get(path);
      if (!entry) deleted.push(path);
      else if (!was) added.push(path);
      else if (!sameContent(was, entry)) changed.push(path);
    }
    out.set(seq, [added.sort(), changed.sort(), deleted.sort()]);
  }
  return out;
}

test('activity lists every commit newest first with the files it added, changed and deleted, leaves out moves, and pages', async () => {
  const clock = { now: 1_800_000_000_000 };
  const net = new SimStore(new MemoryStore(() => clock.now));
  // Snapshots and digests every 4 commits, so pages start inside intervals and settle across them.
  const [a, b] = ['A', 'B'].map((n) => new Device(n, net, clock, { snapshotEvery: 4 }));
  const step = async (d: Device, edit: () => void) => {
    clock.now += 60_000;
    edit();
    await d.sync();
  };
  await step(a, () => (a.fs.put('one.md', '1\n'), a.fs.put('two.md', '2\n')));
  await b.sync();
  await step(b, () => b.fs.put('one.md', '1 by B\n'));
  await a.sync();
  await step(a, () => (a.fs.remove('two.md'), a.fs.put('three.md', '3\n')));
  for (let i = 0; i < 6; i++) {
    const d = i % 2 ? a : b;
    await step(d, () => d.fs.put(i === 4 ? 'four.md' : 'one.md', `edit ${i}\n`));
  }
  await a.sync();
  const repo = await Repo.open(net, 'test passphrase', { kdfIterations: TEST_CONFIG.kdfIterations!, chunk: TEST_CONFIG.chunk! });
  const st = LocalState.parse(await a.state.load());
  // A commit that only moves stored data is not activity.
  await repo.writeCommit({ seq: st.lastSeq + 1, device: 'A', time: clock.now, changes: [{ path: 'three.md', entry: st.remote.get('three.md')! }], prev: st.head, moved: true });
  const last = st.lastSeq + 1;
  const cfg = a.config;

  const all = await listActivity(repo, last, cfg);
  assert.equal(all.next, undefined);
  const expected = await truth(repo, last);
  assert.deepEqual(all.items.map((x) => x.seq), [...expected.keys()].reverse());
  for (const x of all.items) assert.deepEqual([x.added, x.changed, x.deleted], expected.get(x.seq), `commit ${x.seq}`);
  assert.deepEqual(files(all.items.at(-1)!), [1, 'A', ['one.md', 'two.md'], [], []]);
  assert.deepEqual(files(all.items.at(-3)!), [3, 'A', ['three.md'], [], ['two.md']]);

  // Pages of three, each continuing where the last stopped, list every commit once and alike.
  const paged: Activity[] = [];
  for (let before: number | undefined = Infinity; before !== undefined; ) {
    const page = await listActivity(repo, last, cfg, { limit: 3, beforeSeq: before });
    assert.ok(page.items.length <= 3);
    paged.push(...page.items);
    before = page.next;
  }
  assert.deepEqual(paged, all.items);
});

test('in a shared folder with members, activity names each change’s member, and the member changes with the lists before and after', async () => {
  const { owner, writer, join, keys } = await memberShare();
  owner.fs.put('plan.md', 'v1\n');
  await owner.sync();
  const lan = await writer('Lan');
  await lan.sync();
  lan.fs.put('plan.md', 'v2\n');
  await lan.sync();
  const tom = await join('Tom', 'read');
  await tom.sync();
  await owner.engine.removeMember(tom.keys!.id);
  await owner.sync();
  const { repo, st } = await owner.engine.view();
  const { items } = await listActivity(repo, st.lastSeq, owner.config);
  const names = (list: { name: string; pub?: string }[]) => list.map((m) => `${m.name}${m.pub ? '+' : ''}`);
  assert.deepEqual(
    items.map((x) => (x.members ? ['members', names(x.members.before), names(x.members.after)] : [x.signer, x.added, x.changed])),
    [
      ['members', ['Vu+', 'Lan+', 'Tom'], ['Vu+', 'Lan+']],
      ['members', ['Vu+', 'Lan+'], ['Vu+', 'Lan+', 'Tom']],
      [lan.keys!.id, [], ['plan.md']],
      ['members', ['Vu+', 'Lan'], ['Vu+', 'Lan+']],
      ['members', ['Vu+'], ['Vu+', 'Lan']],
      [keys.id, ['plan.md'], []],
      ['members', [], ['Vu+']],
    ],
  );
});

const m = (id: string, name: string, role: Member['role'], o: Partial<Member> = {}): Member => ({ id, name, role, ...o });

test('member changes read as who started the folder, was invited, joined or was removed', () => {
  const vu = m('vuvuvuvu', 'Vu', 'owner', { pub: 'p' });
  assert.deepEqual(memberEvents([], [vu]), ['Vu started sharing this folder']);
  const lan = m('lanlanla', 'Lan', 'write');
  const mai = m('maimaima', 'Mai', 'read');
  const pub = m('pubpubpu', 'Public readers', 'read', { follow: true });
  assert.deepEqual(memberEvents([vu], [vu, lan, mai, pub]), ['Lan was invited to edit', 'Mai was invited to read', 'A follow link, “Public readers”, was made']);
  assert.deepEqual(memberEvents([vu, lan], [vu, { ...lan, pub: 'q' }]), ['Lan joined']);
  assert.deepEqual(memberEvents([vu, lan, pub], [vu]), ['Lan was removed', 'The follow link “Public readers” was removed']);
  assert.deepEqual(memberEvents([vu, lan], [vu, lan]), [], 'a list put back as it was says nothing');
});

test('who made a change: a member by the name it had then, this device’s own member as you, a device in a folder shared with a passphrase', () => {
  const changes: MemberChange[] = [
    { seq: 1, gen: 1, members: [m('vuvuvuvu', 'Vu', 'owner', { pub: 'p' })] },
    { seq: 3, gen: 2, members: [m('vuvuvuvu', 'Vu', 'owner', { pub: 'p' }), m('tomtomto', 'Tom', 'write', { pub: 't' })] },
    { seq: 9, gen: 3, members: [m('vuvuvuvu', 'Vu', 'owner', { pub: 'p' })] },
  ];
  const self: Self = { member: 'vuvuvuvu', device: 'mac', changes };
  assert.equal(memberName(changes, 'tomtomto', 5), 'Tom');
  assert.equal(memberName(changes, 'tomtomto', 12), 'Tom', 'removed since: the name it had');
  assert.equal(memberName(changes, 'nobodyyy', 5), undefined);
  assert.equal(whoLabel({ seq: 5, device: 'tom-phone', signer: 'tomtomto' }, self), 'Tom');
  assert.equal(whoLabel({ seq: 5, device: 'mac', signer: 'vuvuvuvu' }, self), 'You');
  assert.equal(whoLabel({ seq: 5, device: 'iphone', signer: 'vuvuvuvu' }, self), 'You, on iphone');
  assert.equal(whoLabel({ seq: 5, device: 'odd', signer: 'nobodyyy' }, self), 'odd');
  const legacy: Self = { device: 'mac', changes: [] };
  assert.equal(whoLabel({ seq: 5, device: 'mac' }, legacy), 'This device');
  assert.equal(whoLabel({ seq: 5, device: 'desktop-ab12' }, legacy), 'desktop-ab12');
});

test('Versions name who saved each version as Activity does in a shared folder with members, and the device elsewhere', async () => {
  const { owner, writer, keys } = await memberShare();
  owner.fs.put('plan.md', 'v1\n');
  await owner.sync();
  const ann = await writer('Ann');
  await ann.sync();
  ann.fs.put('plan.md', 'v2\n');
  await ann.sync();
  await owner.sync();
  const { st } = await owner.engine.view();
  const self: Self = { member: keys.id, device: owner.config.deviceName, changes: [...st.members] };
  const versions = await owner.engine.history('plan.md');
  assert.deepEqual(versions.map((v) => savedBy(v, self)), ['Ann', 'you']);
  assert.deepEqual(versions.map((v) => v.signer), [ann.keys!.id, keys.id]);
  assert.equal(savedBy({ seq: 5, device: 'ann-mbp', signer: keys.id }, self), 'you, on ann-mbp');
  // The vault, or a folder shared with a passphrase: nobody signs, so the device.
  const legacy: Self = { device: 'mac', changes: [] };
  assert.equal(savedBy({ seq: 5, device: 'mac' }, legacy), 'this device');
  assert.equal(savedBy({ seq: 5, device: 'ann-mbp' }, legacy), 'ann-mbp');
});

test('the Activity rows: a row per change with its files, changed first, and a row per member event', () => {
  const self: Self = { member: 'vuvuvuvu', device: 'mac', changes: [{ seq: 1, gen: 1, members: [m('vuvuvuvu', 'Vu', 'owner', { pub: 'p' }), m('lanlanla', 'Lan', 'write', { pub: 'q' })] }] };
  const rows = activityRows(
    [
      { seq: 4, time: 40, device: 'lan', signer: 'lanlanla', added: ['b.md'], changed: ['a.md'], deleted: ['c.md'] },
      { seq: 3, time: 30, device: 'mac', signer: 'vuvuvuvu', added: [], changed: [], deleted: [], members: { before: [m('vuvuvuvu', 'Vu', 'owner'), m('tomtomto', 'Tom', 'read')], after: [m('vuvuvuvu', 'Vu', 'owner')] } },
      { seq: 2, time: 20, device: 'mac', signer: 'vuvuvuvu', added: [], changed: [], deleted: [], members: { before: [], after: [] } },
    ],
    self,
  );
  assert.deepEqual(rows, [
    { seq: 4, time: 40, who: 'Lan', text: '1 added, 1 changed, 1 deleted', files: [{ path: 'a.md', kind: 'changed' }, { path: 'b.md', kind: 'added' }, { path: 'c.md', kind: 'deleted' }] },
    { seq: 3, time: 30, who: '', text: 'Tom was removed', files: [] },
  ]);
});

const NOTHING = { added: [], changed: [], deleted: [] };
/** Commits as `listActivity` lists them, newest first, numbered from `from` down and as many seconds apart as each says. */
function log(from: number, ...commits: (Partial<Activity> & { after?: number })[]): Activity[] {
  let time = 1_800_000_000_000;
  return commits.map(({ after = 5, ...c }, i) => ({ seq: from - i, time: (time -= after * 1000), device: 'phone', ...NOTHING, ...c }));
}
const ALL = { more: false, isSettings: (path: string) => path.startsWith('.obsidian/') };
const mac: Self = { device: 'mac', changes: [] };
const shown = (r: OperationRow) => [r.seq, r.first, r.text, r.files.map((f) => `${f.kind} ${f.path} @${f.seq}`)];

test('a row for what one device sent together says what it came to for each file, and which commit made the version of it to show', () => {
  const rows = operationRows(
    log(
      9,
      { changed: ['a.md'], deleted: ['edited, then gone.md', 'here briefly.md'], added: ['back.md'] },
      { changed: ['new.md', 'edited, then gone.md'] },
      { added: ['new.md', 'here briefly.md'], changed: ['a.md'], deleted: ['back.md'] },
      { changed: ['old.md'], after: 61 },
      { device: 'mac', changed: ['old.md'] },
    ),
    mac,
    ALL,
  );
  assert.deepEqual(rows.map(shown), [
    [9, 7, '1 added, 2 changed, 1 deleted', ['changed a.md @9', 'changed back.md @9', 'added new.md @8', 'deleted edited, then gone.md @9']],
    [6, 6, '1 changed', ['changed old.md @6']],
    [5, 5, '1 changed', ['changed old.md @5']],
  ]);
  assert.deepEqual(rows.map((r) => [r.who, r.here]), [['phone', false], ['phone', false], ['This device', true]]);
});

test('a row says when it began once it took more than a minute, and otherwise only when it ended', () => {
  const typed = (...after: number[]) => operationRows(log(9, ...after.map((s) => ({ changed: ['a.md'], after: s }))), mac, ALL);
  const [long] = typed(0, 50, 50);
  assert.equal(spanLabel(long, '14:11'), `${timeLabel(long.time - 100_000)} to 14:11`);
  const [short] = typed(0, 30, 30);
  assert.deepEqual([short.first, spanLabel(short, '14:11')], [7, '14:11']);
});

test('a member change among commits sent together does not part them: it is a row of its own beside theirs', () => {
  const members = { before: [m('lanlanla', 'Lan', 'write')], after: [] };
  const rows = operationRows(log(9, { changed: ['a.md'] }, { members }, { added: ['b.md'] }, { members, device: 'mac' }), mac, ALL);
  assert.deepEqual(rows.map((r) => [r.seq, r.first, r.who, r.text, r.here]), [
    [9, 7, 'phone', '1 added, 1 changed', false],
    [8, 8, '', 'Lan was removed', false],
    [6, 6, '', 'Lan was removed', true],
  ]);
});

test('what cancels itself out has no row, unless its beginning is still to be loaded', () => {
  const items = log(9, { deleted: ['x.md'] }, { added: ['x.md'] }, { added: ['kept.md'] });
  assert.deepEqual(operationRows(items.slice(0, 2), mac, ALL), []);
  assert.deepEqual(operationRows(items.slice(0, 2), mac, { ...ALL, more: true }).map(shown), [[9, 8, 'no files changed', []]]);
  assert.deepEqual(operationRows(items, mac, ALL).map(shown), [[9, 7, '1 added', ['added kept.md @7']]]);
});

test('settings files are gathered on a line of their own', () => {
  const settings = Array.from({ length: 12 }, (_, i) => `.obsidian/plugins/p${String(i).padStart(2, '0')}/data.json`);
  const [r] = operationRows(log(9, { changed: ['a.md', ...settings.slice(1)], added: settings.slice(0, 1) }), mac, ALL);
  assert.deepEqual([r.text, r.files.map((f) => f.path), r.settings.length], ['1 added, 12 changed', ['a.md'], 12]);
  assert.deepEqual([settingsLine(12, true), settingsLine(12, false), settingsLine(1, false)], ['and 12 settings files', '12 settings files', '1 settings file']);
});

test('each row of the Activity screen is what Undo on it takes back, on any log and in pages of any size', async () => {
  const DEVICES = [['mac', 'vuvuvuvu'], ['phone', 'vuvuvuvu'], ['phone', 'lanlanla'], ['tablet', undefined]] as const;
  const cfg = new Device('mac', new MemoryStore(), { now: 0 }).config;
  for (let seed = 1; seed <= 6; seed++) {
    const random = rng(seed);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
    const repo = await Repo.open(new MemoryStore(), 'test passphrase', { kdfIterations: TEST_CONFIG.kdfIterations!, chunk: TEST_CONFIG.chunk! });
    const files = new Map<string, Entry>();
    const commits: Commit[] = [];
    let time = 1_800_000_000_000;
    let by = pick(DEVICES);
    for (let seq = 1; seq <= 70; seq++) {
      if (random() < 0.25) by = pick(DEVICES);
      time += pick([5_000, 30_000, 60_000, 60_001, 600_000, -20_000]);
      const kind = random();
      const c: Commit = { seq, device: by[0], time, changes: [], ...(by[1] && { signer: by[1], sig: 's', listSeq: 0 }) };
      if (kind < 0.12) Object.assign(c, { moved: true, changes: [...files].slice(0, 2).map(([path, entry]): Change => ({ path, entry })) });
      else if (kind < 0.24) Object.assign(c, { moved: true, members: { gen: seq, members: [m('vuvuvuvu', `Vu ${seq}`, 'owner')], earlier: [] } });
      else {
        for (const path of new Set([pick(['a.md', 'b.md', 'c.md']), pick(['b.md', 'd.md'])])) {
          const entry = files.has(path) && random() < 0.4 ? null : { size: 1, mtime: 1, chunks: [{ id: pick(['x', 'y', 'z']), pack: 'p', off: 0, len: 1, size: 1 }] };
          c.changes.push({ path, entry });
          if (entry) files.set(path, entry);
          else files.delete(path);
        }
      }
      assert.ok(await repo.writeCommit(c));
      commits.push(c);
    }
    const last = commits.length;
    const ops = new Map<number, Operation>();
    for (const c of commits) if (!c.moved) ops.set(c.seq, await operationAt(repo, last, cfg, c.seq));
    const kindOf = (ch: Operation['changes'][number]) => (!ch.before ? 'added' : ch.after ? 'changed' : 'deleted');

    for (const limit of [1, 2, 7, Infinity]) {
      const pages = new ActivityPages(async () => repo, (r, beforeSeq) => listActivity(r, last, cfg, { limit, beforeSeq }));
      while (await pages.next()) {
        const rows = operationRows(pages.items, mac, { ...ALL, more: pages.more }).filter((r) => r.who);
        const oldest = pages.items.findLast((a) => !a.members)?.seq ?? Infinity;
        const where = `seed ${seed}, pages of ${limit}, ${pages.items.length} loaded`;
        for (const r of rows) {
          const op = ops.get(r.seq)!;
          assert.equal(op.seq, r.seq, where);
          // Only the last row can still grow.
          if (op.first < oldest) {
            assert.deepEqual([r, r.first, pages.more], [rows.at(-1), oldest, true], where);
            continue;
          }
          assert.equal(r.first, op.first, where);
          const left = new Map(op.changes.map((ch) => [ch.path, kindOf(ch)]));
          for (const f of r.files) {
            assert.equal(f.kind, left.get(f.path) ?? 'changed', where);
            left.delete(f.path);
            assert.equal(f.seq, commits.findLast((c) => c.seq <= r.seq && !c.moved && c.changes.some((ch) => ch.path === f.path) && pages.items.some((a) => a.seq === c.seq && [...a.added, ...a.changed, ...a.deleted].includes(f.path)))!.seq, where);
          }
          assert.deepEqual([...left], [], `${where}: Undo would change a file the row does not name`);
        }
        const named = new Set(rows.map((r) => r.seq));
        for (const op of ops.values()) if (op.changes.length && op.seq >= oldest) assert.ok(named.has(op.seq), `${where}: no row for ${op.first} to ${op.seq}`);
      }
    }
  }
});

test('a line stands under what is new since the list was last shown here, and only when some of it was made elsewhere', () => {
  const rows = (...made: [number, boolean][]) => made.map(([seq, here]) => ({ seq, here }) as OperationRow);
  const three = rows([9, true], [8, false], [5, true], [3, false]);
  assert.equal(newAbove(three, undefined, 9), undefined, 'the first time');
  assert.equal(newAbove(three, 9, 9), undefined, 'nothing new');
  assert.equal(newAbove(three, 8, 9), undefined, 'only this device’s own');
  assert.equal(newAbove(three, 7, 9), 2);
  assert.equal(newAbove(three, 5, 9), 2);
  assert.equal(newAbove(three, 4, 9), 3);
  assert.equal(newAbove(three, 2, 9), undefined, 'what was shown before is not loaded yet');
  assert.equal(newAbove(three, 10, 9), undefined, 'the history ends before it: another storage since');
  assert.equal(newAbove([], 4, 9), undefined);
});

test('the notice after a sync names who else changed how many files, together, and stays quiet for this device’s own member', () => {
  const a = (signer: string | undefined, name: string, paths: string[], device = 'phone'): Arrival => ({ seq: 1, time: 1, device, ...(signer && { signer, name }), paths });
  const self: Self = { member: 'vuvuvuvu', device: 'mac', changes: [] };
  assert.equal(arrivalLine('Family', [a('lanlanla', 'Lan', ['a.md', 'b.md']), a('lanlanla', 'Lan', ['b.md', 'c.md'])], self), 'Lan changed 3 notes in “Family”');
  assert.equal(arrivalLine('Family', [a('lanlanla', 'Lan', ['a.md']), a('tomtomto', 'Tom', ['x.png'])], self), 'Lan and Tom changed 2 files in “Family”');
  assert.equal(
    arrivalLine('Family', [a('lanlanla', 'Lan', ['a.md']), a('tomtomto', 'Tom', ['b.md']), a('maimaima', 'Mai', ['c.md']), a('annannan', 'Ann', ['d.md'])], self),
    'Lan, Tom and 2 others changed 4 notes in “Family”',
  );
  assert.equal(arrivalLine('Family', [a('vuvuvuvu', 'Vu', ['a.md'], 'iphone')], self), '', 'the owner’s own other device');
  assert.equal(arrivalLine('Work', [a(undefined, '', ['a.md'], 'desktop-1')], { device: 'mac', changes: [] }), 'desktop-1 changed 1 note in “Work”');
  assert.equal(arrivalLine('Work', [a(undefined, '', ['a.md'], 'mac')], { device: 'mac', changes: [] }), '');
  assert.equal(arrivalLine('Work', [], self), '');
});

test('activity pages continue where the last one stopped, and a page still loading when the place changes is dropped', async () => {
  const item = (seq: number) => ({ seq, time: seq, device: 'd', added: [], changed: [], deleted: [] });
  const asked: (number | undefined)[] = [];
  let release!: () => void;
  let hold = false;
  const pages = new ActivityPages(
    async () => 'look',
    async (_look: string, before: number | undefined) => {
      asked.push(before);
      if (hold) await new Promise<void>((r) => (release = r));
      const top = Math.min(before === undefined ? 5 : before - 1, 5);
      const items = [top, top - 1].filter((s) => s > 0).map(item);
      return { items, ...(items.at(-1)!.seq > 1 && { next: items.at(-1)!.seq }) };
    },
  );
  assert.ok(await pages.next());
  assert.ok(await pages.next());
  assert.ok(await pages.next());
  assert.equal(pages.more, false);
  assert.ok(!(await pages.next()), 'nothing more to load');
  assert.deepEqual(pages.items.map((x) => x.seq), [5, 4, 3, 2, 1]);
  assert.deepEqual(asked, [undefined, 4, 2]);
  pages.reset();
  hold = true;
  const loading = pages.next();
  await new Promise((r) => setTimeout(r, 0));
  pages.reset();
  release();
  assert.ok(!(await loading));
  assert.deepEqual(pages.items, []);
});

test('leaving out this device’s changes loads on until there are enough others, a few pages at most', async () => {
  const history = (others: (seq: number) => boolean) =>
    new ActivityPages(
      async () => 'look',
      async (_: string, before = 1000) => ({
        items: [1, 2, 3].map((i) => ({ seq: before - i, time: (before - i) * 1e6, device: others(before - i) ? 'phone' : 'mac', ...NOTHING, changed: ['a.md'] })),
        next: before - 3,
      }),
    );
  const others = (pages: ActivityPages<string>) => operationRows(pages.items, mac, { ...ALL, more: pages.more }).filter((r) => !r.here).length;
  const go = async (pages: ActivityPages<string>, after = 0) => {
    let drawn = 0;
    await pages.nextFew(() => others(pages) >= after + FEW_ROWS, () => {
      assert.ok(pages.loading, 'drawn as loading');
      drawn++;
    });
    return [pages.items.length / 3, others(pages), drawn];
  };
  const most = history((seq) => seq % 6 !== 0);
  assert.deepEqual(await go(most), [4, 10, 4]);
  assert.deepEqual(await go(most, 10), [8, 20, 4]);
  const none = history(() => false);
  assert.deepEqual(await go(none), [5, 0, 5]);
  assert.deepEqual(await go(none), [10, 0, 5]);
});

test('activity for the vault, or a legacy shared folder, reads device names, through the same steps the screen takes', async () => {
  const clock = { now: 1_800_000_000_000 };
  const net = new SimStore(new MemoryStore(() => clock.now));
  const [a, b] = ['mac', 'desktop-1'].map((n) => new Device(n, net, clock));
  a.fs.put('a.md', 'a\n');
  await a.sync();
  await b.sync();
  b.fs.put('a.md', 'a, by B\n');
  const r = await b.sync();
  assert.deepEqual(r.arrived, []);
  const got = await a.sync();
  assert.equal(arrivalLine('Work', got.arrived, { device: 'mac', changes: [] }), 'desktop-1 changed 1 note in “Work”');
  const { repo, st } = await a.engine.view();
  const { items } = await listActivity(repo, st.lastSeq, a.config);
  assert.deepEqual(activityRows(items, { device: 'mac', changes: [] }).map((x) => [x.who, x.text]), [['desktop-1', '1 changed'], ['This device', '1 added']]);
  b.fs.files.delete('a.md');
  b.fs.put('b.md', 'b\n');
  await b.sync();
  assert.deepEqual((await a.sync()).arrived.map((x) => [[...x.paths].sort(), x.deleted]), [[['a.md', 'b.md'], ['a.md']]]);
});

test('what came in lately from the other devices, newest first, a line for what each sent in one go', () => {
  const now = 1_800_000_000_000;
  const min = 60_000;
  const from = (device: string, ago: number, ...paths: string[]): Arrival => ({ seq: 1, time: now - ago, device, paths });
  const gone = new Set(['Old name.md', 'Deleted.md']);
  const lines = (...arrivals: Arrival[]) =>
    recentArrivals(arrivals, { device: 'Mac', configDir: '.obsidian', here: (path) => !gone.has(path), now }).map((pieces) => pieces.map((p) => (typeof p === 'string' ? p : `[${p.name}]`)).join(''));

  assert.deepEqual(lines(), []);
  assert.deepEqual(lines(from('iPhone', 2 * min, 'Home/Groceries.md')), ['From iPhone, 2 minutes ago: [Groceries]']);
  assert.deepEqual(
    lines(from('iPhone', 6 * min, 'a.md', 'b.md', 'c.md', 'Groceries.md'), from('iPhone', 4 * min, 'Daily/2026-12-22.md'), from('iPhone', 2 * min, 'Home/Groceries.md')),
    ['From iPhone, 2 minutes ago: [Groceries], [2026-12-22] and 4 more'],
  );
  assert.deepEqual(lines(from('iPhone', 0, 'a.md', 'photo.PNG', 'c.md')), ['From iPhone, just now: [a], [photo.PNG] and [c]'], 'three are named, as "1 more" would be no shorter');
  assert.deepEqual(
    lines(from('iPhone', 60 * min, 'a.md'), from('iPad', 30 * min, 'b.md'), from('iPhone', 5 * min, 'c.md'), from('Mac', 1 * min, 'mine.md')),
    ['From iPhone, 5 minutes ago: [c]', 'From iPad, 30 minutes ago: [b]', 'From iPhone, 1 hour ago: [a]'],
    'apart when long apart, and without what this device sent',
  );
  const settings = Array.from({ length: 12 }, (_, i) => `.obsidian/plugins/p${i}/data.json`);
  assert.deepEqual(lines(from('iPhone', 2 * min, 'a.md', ...settings)), ['From iPhone, 2 minutes ago: [a] and 12 settings files']);
  assert.deepEqual(lines(from('iPhone', 2 * min, ...settings.slice(0, 1))), ['From iPhone, 2 minutes ago: 1 settings file']);
  assert.deepEqual(lines(from('iPhone', 2 * min, 'Old name.md', 'New name.md')), ['From iPhone, 2 minutes ago: [New name]'], 'a file that is gone is not offered');
  assert.deepEqual(lines(from('iPhone', 2 * min, 'Old name.md', 'Deleted.md')), ['From iPhone, 2 minutes ago: 2 files not on this device now']);
  const deleted = (ago: number, ...paths: string[]): Arrival => ({ ...from('iPhone', ago, ...paths), deleted: paths });
  assert.deepEqual(lines(deleted(0, 'a.md', 'b.md')), ['From iPhone, just now: 2 files deleted'], 'files kept here although deleted there did not come in');
  assert.deepEqual(lines(from('iPhone', 1 * min, 'c.md'), deleted(0, 'a.md')), ['From iPhone, just now: [c]']);
  assert.deepEqual(lines(from('iPhone', 1 * min, 'Old name.md'), deleted(0, 'a.md')), ['From iPhone, just now: 1 file not on this device now and 1 file deleted']);
  assert.deepEqual(lines(deleted(1 * min, 'a.md'), from('iPhone', 0, 'a.md')), ['From iPhone, just now: [a]'], 'the newest change to a file counts');
  assert.deepEqual(lines(from('iPhone', 1 * min, 'a.md'), deleted(0, 'a.md')), ['From iPhone, just now: 1 file deleted']);
  const eight = lines(...Array.from({ length: 8 }, (_, i) => from(`d${i}`, i * min, 'a.md')));
  assert.deepEqual([eight.length, eight[0]], [5, 'From d0, just now: [a]'], 'a few rows');
});
