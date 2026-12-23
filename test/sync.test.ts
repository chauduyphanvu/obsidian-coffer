import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SafetyError, SyncEngine, deleteLimit } from '../src/core/engine.ts';
import { LocalState } from '../src/core/state.ts';
import type { RemoteStore } from '../src/core/types.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { rng, SimStore } from '../src/testing/netsim.ts';
import { Device, lossy } from './helpers.ts';

const DAY = 86_400_000;

function setup(names = ['A', 'B'], config = {}) {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  const net = new SimStore(mem);
  const devices = names.map((n) => new Device(n, net, clock, config));
  return { clock, mem, net, devices };
}

const random = (n: number, seed: number) => {
  const r = rng(seed);
  return Uint8Array.from({ length: n }, () => (r() * 256) | 0);
};

test('create, edit and delete travel between devices', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('notes/one.md', 'hello\n');
  a.fs.put('img/pic.png', random(50_000, 1));
  a.fs.put('empty.md', '');
  await a.sync();
  const r = await b.sync();
  assert.equal(r.pulled, 3);
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(b.fs.files.get('notes/one.md')!.mtime, a.fs.files.get('notes/one.md')!.mtime);

  b.fs.put('notes/one.md', 'hello\nworld\n');
  await b.sync();
  await a.sync();
  assert.equal(a.fs.text('notes/one.md'), 'hello\nworld\n');

  a.fs.files.delete('img/pic.png');
  assert.equal((await a.sync()).deletedRemote, 1);
  assert.equal((await b.sync()).deletedLocal, 1);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a sync with nothing to do costs two empty reads, and a small edit one inline write and one read of the commit before it', async () => {
  const { devices: [a, b], net } = setup();
  a.fs.put('a.md', 'x\n');
  await a.sync();
  await b.sync();
  net.reset();
  await a.sync();
  assert.deepEqual(net.stats, { get: 2, put: 0, list: 0, delete: 0, up: 0, down: 0 });
  a.fs.put('a.md', 'x\ny\n');
  net.reset();
  await a.sync();
  assert.deepEqual([net.stats.get, net.stats.put, net.stats.list], [1, 1, 0]);
  net.reset();
  await b.sync();
  assert.equal(b.fs.text('a.md'), 'x\ny\n');
  assert.equal(net.stats.get, 2);
});

test('nothing readable is stored remotely', async () => {
  const { devices: [a], mem } = setup();
  a.fs.put('Secret Project/plan.md', 'the launch code is swordfish\n'.repeat(20));
  await a.sync();
  for (const [key, o] of mem.objects) {
    const text = Buffer.from(o.data).toString('latin1');
    assert.ok(!/Secret|plan\.md|swordfish/.test(key + text), key);
  }
});

test('edits to different parts of a note merge', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('n.md', '# Title\n\none\n\ntwo\n\nthree\n');
  await a.sync();
  await b.sync();
  a.fs.put('n.md', '# Title\n\nONE\n\ntwo\n\nthree\n');
  b.fs.put('n.md', '# Title\n\none\n\ntwo\n\nthree\n\nfour\n');
  await a.sync();
  const r = await b.sync();
  assert.equal(r.merged, 1);
  assert.deepEqual(r.conflictCopies, []);
  await a.sync();
  assert.equal(a.fs.text('n.md'), '# Title\n\nONE\n\ntwo\n\nthree\n\nfour\n');
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('edits to different sentences of one paragraph merge', async () => {
  const { devices: [a, b] } = setup();
  const text = (...s: string[]) => `${s.join(' ')}\n`;
  a.fs.put('n.md', text('The weather was warm and the market was busy.', 'We bought bread and cheese for the trip.'));
  await a.sync();
  await b.sync();
  a.fs.put('n.md', text('The weather was very warm and the market was busy.', 'We bought bread and cheese for the trip.'));
  b.fs.put('n.md', text('The weather was warm and the market was busy.', 'We bought bread and butter for the trip.'));
  await a.sync();
  const r = await b.sync();
  assert.equal(r.merged, 1);
  assert.deepEqual(r.conflictCopies, []);
  await a.sync();
  const merged = text('The weather was very warm and the market was busy.', 'We bought bread and butter for the trip.');
  assert.equal(a.fs.text('n.md'), merged);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('properties edited on two devices merge key by key', async () => {
  const { devices: [a, b] } = setup();
  const note = (props: string) => `---\n${props}---\nBody\n`;
  a.fs.put('n.md', note('title: Draft\nstatus: todo\ntags: [a]\n'));
  await a.sync();
  await b.sync();
  a.fs.put('n.md', note('title: Draft\nstatus: done\ntags: [a, b]\n'));
  b.fs.put('n.md', note('title: Final\nstatus: todo\ntags: [a, c]\n'));
  await a.sync();
  const r = await b.sync();
  assert.equal(r.merged, 1);
  assert.deepEqual(r.conflictCopies, []);
  await a.sync();
  assert.equal(a.fs.text('n.md'), note('title: Final\nstatus: done\ntags: [a, b, c]\n'));
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a canvas edited on two devices merges node by node', async () => {
  const { devices: [a, b] } = setup();
  const node = (id: string, extra: object = {}) => ({ id, type: 'text', text: `note ${id}`, x: 0, y: 0, width: 250, height: 60, ...extra });
  const canvas = (...nodes: object[]) => `{\n\t"nodes":[\n${nodes.map((n) => `\t\t${JSON.stringify(n)}`).join(',\n')}\n\t],\n\t"edges":[]\n}`;
  a.fs.put('board.canvas', canvas(node('a'), node('b')));
  await a.sync();
  await b.sync();
  a.fs.put('board.canvas', canvas(node('a', { x: 300 }), node('b'), node('c')));
  b.fs.put('board.canvas', canvas(node('a', { text: 'reworded' }), node('b', { y: -80 })));
  await a.sync();
  const r = await b.sync();
  assert.equal(r.merged, 1);
  assert.deepEqual(r.conflictCopies, []);
  await a.sync();
  assert.equal(a.fs.text('board.canvas'), canvas(node('a', { x: 300, text: 'reworded' }), node('b', { y: -80 }), node('c')));
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('three devices editing different sentences of one paragraph at once converge on all three edits', async () => {
  const { devices } = setup(['A', 'B', 'C']);
  const [a, b, c] = devices;
  const text = (planned: string, car: string, lake: string) =>
    `Monday we ${planned} the trip together. Tuesday we packed the ${car} early. Wednesday we drove north all day. Thursday we reached the ${lake} at dusk.\n`;
  a.fs.put('log.md', text('planned', 'car', 'lake'));
  await a.sync();
  await Promise.all([b.sync(), c.sync()]);
  a.fs.put('log.md', text('carefully planned', 'car', 'lake'));
  b.fs.put('log.md', text('planned', 'old car', 'lake'));
  c.fs.put('log.md', text('planned', 'car', 'quiet lake'));
  const copies: string[] = [];
  const results = await Promise.all(devices.map((d) => d.sync()));
  for (let pass = 0; pass < 4; pass++) results.push(...(await Promise.all(devices.map((d) => d.sync()))));
  for (const r of results) copies.push(...r.conflictCopies);
  assert.deepEqual(copies, []);
  assert.ok(results.some((r) => r.merged > 0));
  for (const d of devices) assert.equal(d.fs.text('log.md'), text('carefully planned', 'old car', 'quiet lake'));
  assert.deepEqual([...a.fs.files.keys()], ['log.md']);
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.deepEqual(c.snapshot(), a.snapshot());
});

test('overlapping edits keep both versions', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('n.md', 'line\n');
  await a.sync();
  await b.sync();
  a.fs.put('n.md', 'from A\n');
  b.fs.put('n.md', 'from B\n');
  await a.sync();
  const r = await b.sync();
  assert.equal(r.conflictCopies.length, 1);
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(a.fs.text('n.md'), 'from A\n');
  assert.equal(a.fs.text(r.conflictCopies[0]), 'from B\n');
  assert.match(r.conflictCopies[0], /^n \(conflict B \d{8}-\d{6}\)\.md$/);
});

for (const [ending, name] of [['\n', 'with'], ['', 'without']]) {
  test(`lines two devices add to the end of one daily note are both kept, storage's first (${name} a final line break)`, async () => {
    const { devices: [a, b] } = setup();
    const day = (...lines: string[]) => lines.join('\n') + ending;
    a.fs.put('Daily/2026-11-14.md', day('# 2026-11-14', '', '- coffee'));
    await a.sync();
    await b.sync();
    a.fs.put('Daily/2026-11-14.md', day('# 2026-11-14', '', '- coffee', '- from A'));
    b.fs.put('Daily/2026-11-14.md', day('# 2026-11-14', '', '- coffee', '- from B'));
    await a.sync();
    const r = await b.sync();
    assert.equal(r.merged, 1);
    assert.deepEqual(r.conflictCopies, []);
    await a.sync();
    assert.equal(a.fs.text('Daily/2026-11-14.md'), day('# 2026-11-14', '', '- coffee', '- from A', '- from B'));
    assert.deepEqual(b.snapshot(), a.snapshot());
  });
}

test('one note made on two devices before either synced keeps both versions', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('other.md', 'x\n');
  await a.sync();
  await b.sync();
  // With no version both had, a task ticked on one side cannot be told from two tasks.
  const day = (tasks: string[]) => `# 2026-11-14\n\n## Tasks\n${tasks.map((t) => `- ${t}\n`).join('')}`;
  const canvas = (id: string) => `{\n\t"nodes":[\n\t\t{"id":"${id}","type":"text","text":"${id}","x":0,"y":0,"width":250,"height":60}\n\t],\n\t"edges":[]\n}`;
  a.fs.put('Daily/2026-11-14.md', day(['[x] buy milk']));
  b.fs.put('Daily/2026-11-14.md', day(['[ ] buy milk', '[ ] call Sam']));
  a.fs.put('Untitled.canvas', canvas('a'));
  b.fs.put('Untitled.canvas', canvas('b'));
  await a.sync();
  const r = await b.sync();
  assert.equal(r.merged, 0);
  assert.equal(r.conflictCopies.length, 2);
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(a.fs.text('Daily/2026-11-14.md'), day(['[x] buy milk']));
  assert.equal(a.fs.text(r.conflictCopies.find((p) => p.endsWith('.md'))!), day(['[ ] buy milk', '[ ] call Sam']));
  assert.equal(a.fs.text('Untitled.canvas'), canvas('a'));
});

test('one note made on two devices before either synced needs no copy when one version holds all of the other', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('other.md', 'x\n');
  await a.sync();
  await b.sync();
  const template = '## Tasks\n- [ ] \n\n## Notes\n';
  // A opened today's note and wrote in it; B only opened it. Then the reverse for another day.
  a.fs.put('Daily/2026-11-15.md', '## Tasks\n- [ ] Call the plumber\n- [ ] Buy milk\n\n## Notes\nSlept well.\n');
  b.fs.put('Daily/2026-11-15.md', template);
  a.fs.put('Daily/2026-11-16.md', template);
  b.fs.put('Daily/2026-11-16.md', '## Tasks\n- [ ] Book the dentist\n\n## Notes\n');
  await a.sync();
  const r = await b.sync();
  await a.sync();
  assert.deepEqual(r.conflictCopies, []);
  assert.equal(r.merged, 2);
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(a.fs.text('Daily/2026-11-15.md'), '## Tasks\n- [ ] Call the plumber\n- [ ] Buy milk\n\n## Notes\nSlept well.\n');
  assert.equal(a.fs.text('Daily/2026-11-16.md'), '## Tasks\n- [ ] Book the dentist\n\n## Notes\n');
});

test('a device joining with its own copy of a note keeps both versions even when one holds the other', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('note.md', 'one\n');
  await a.sync();
  // B was copied from A long ago and joins now; A has since removed a line B still has.
  b.fs.put('note.md', 'one\ntwo\n');
  const r = await b.sync();
  assert.equal(r.conflictCopies.length, 1);
  assert.equal(b.fs.text('note.md'), 'one\n');
});

test('binary files and the copy strategy never merge', async () => {
  const { devices: [a, b] } = setup(['A', 'B'], { conflictStrategy: 'copy' });
  a.fs.put('n.md', 'a\nb\nc\n');
  a.fs.put('p.png', random(1000, 1));
  await a.sync();
  await b.sync();
  a.fs.put('n.md', 'A\nb\nc\n');
  b.fs.put('n.md', 'a\nb\nC\n');
  a.fs.put('p.png', random(1000, 2));
  b.fs.put('p.png', random(1000, 3));
  await a.sync();
  const r = await b.sync();
  assert.equal(r.merged, 0);
  assert.equal(r.conflictCopies.length, 2);
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(Object.keys(a.snapshot()).length, 4);
});

for (const conflictStrategy of ['merge', 'copy'] as const) {
  test(`settings changed on two devices are combined, never copied (${conflictStrategy})`, async () => {
    const { devices: [a, b] } = setup(['A', 'B'], { conflictStrategy });
    const j = (v: unknown) => JSON.stringify(v, null, 2);
    const json = (d: typeof a, p: string) => JSON.parse(d.fs.text(p) ?? "null");
    // Joining: both devices already have settings of their own.
    a.fs.put('.obsidian/app.json', j({ spellcheck: true, theme: 'dark' }));
    a.fs.put('.obsidian/community-plugins.json', j(['calendar']));
    a.fs.put('.obsidian/snippets/x.css', 'a {}\n');
    a.fs.put('.obsidian/plugins/p/main.js', 'console.log("A")');
    b.fs.put('.obsidian/app.json', j({ theme: 'light', vimMode: true }));
    b.fs.put('.obsidian/community-plugins.json', j(['dataview']));
    b.fs.put('.obsidian/snippets/x.css', 'b {}\n');
    b.fs.put('.obsidian/plugins/p/main.js', 'console.log("B")');
    await a.sync();
    let r = await b.sync();
    assert.deepEqual(r.conflictCopies, []);
    assert.deepEqual(json(b, '.obsidian/app.json'), { spellcheck: true, theme: 'dark', vimMode: true });
    assert.deepEqual(json(b, '.obsidian/community-plugins.json'), ['calendar', 'dataview']);
    assert.equal(b.fs.text('.obsidian/snippets/x.css'), 'a {}\n');
    assert.equal(b.fs.text('.obsidian/plugins/p/main.js'), 'console.log("A")');
    await a.sync();
    assert.deepEqual(b.snapshot(), a.snapshot());

    // Later: each device changes something, and both change the theme.
    a.fs.put('.obsidian/app.json', j({ spellcheck: false, theme: 'moonstone', vimMode: true }));
    a.fs.put('.obsidian/community-plugins.json', j(['calendar', 'dataview', 'tasks']));
    a.fs.put('.obsidian/snippets/x.css', 'a {}\n\nfrom A {}\n');
    b.fs.put('.obsidian/app.json', j({ spellcheck: true, theme: 'obsidian', vimMode: false, foldHeading: true }));
    b.fs.put('.obsidian/community-plugins.json', j(['dataview']));
    b.fs.put('.obsidian/snippets/x.css', 'from B {}\n\na {}\n');
    await a.sync();
    r = await b.sync();
    assert.deepEqual(r.conflictCopies, []);
    assert.equal(r.merged, 3);
    await a.sync();
    assert.deepEqual(b.snapshot(), a.snapshot());
    assert.deepEqual(json(a, '.obsidian/app.json'), { spellcheck: false, theme: 'moonstone', vimMode: false, foldHeading: true });
    assert.deepEqual(json(a, '.obsidian/community-plugins.json'), ['dataview', 'tasks']);
    assert.equal(a.fs.text('.obsidian/snippets/x.css'), 'from B {}\n\na {}\n\nfrom A {}\n');
    assert.ok(![...a.fs.files.keys()].some((p) => p.includes('conflict')));

    // Two versions of a plugin's code that each add lines at one place are not spliced: the one synced first stays.
    // The user's own snippet keeps both, as a note does.
    a.fs.put('.obsidian/plugins/p/main.js', 'console.log("A")\nfunction fromA() {}\n');
    b.fs.put('.obsidian/plugins/p/main.js', 'console.log("A")\nfunction fromB() {}\n');
    a.fs.put('.obsidian/snippets/x.css', 'from B {}\n\na {}\n\nfrom A {}\n.foo {}\n');
    b.fs.put('.obsidian/snippets/x.css', 'from B {}\n\na {}\n\nfrom A {}\n.bar {}\n');
    await a.sync();
    r = await b.sync();
    assert.deepEqual(r.conflictCopies, []);
    assert.equal(b.fs.text('.obsidian/plugins/p/main.js'), 'console.log("A")\nfunction fromA() {}\n');
    assert.equal(b.fs.text('.obsidian/snippets/x.css'), 'from B {}\n\na {}\n\nfrom A {}\n.foo {}\n.bar {}\n');
  });
}

test('an edit beats a delete, in both directions', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('x.md', 'x\n');
  a.fs.put('y.md', 'y\n');
  await a.sync();
  await b.sync();
  a.fs.files.delete('x.md');
  b.fs.put('x.md', 'x\nedited on B\n');
  a.fs.put('y.md', 'y\nedited on A\n');
  b.fs.files.delete('y.md');
  await a.sync();
  await b.sync();
  await a.sync();
  assert.equal(a.fs.text('x.md'), 'x\nedited on B\n');
  assert.equal(b.fs.text('y.md'), 'y\nedited on A\n');
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a file deleted on one device stays deleted when the other only touched it, but an edit still brings it back', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('touched.md', 'kept as it was\n');
  a.fs.put('edited.md', 'will change\n');
  await a.sync();
  await b.sync();
  a.fs.files.delete('touched.md');
  a.fs.files.delete('edited.md');
  await a.sync();
  // On B, something rewrites one file with the same bytes (a new time only) and really edits the other.
  b.fs.put('touched.md', 'kept as it was\n');
  b.fs.put('edited.md', 'will change\nand did, on B\n');
  const r = await b.sync();
  await a.sync();
  assert.equal(r.deletedLocal, 1);
  assert.equal(b.fs.text('touched.md'), undefined);
  assert.equal(a.fs.text('touched.md'), undefined);
  assert.equal(a.fs.text('edited.md'), 'will change\nand did, on B\n');
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a note moved on one device and edited on the other ends up edited under its new name, whichever side moved it', async () => {
  const { devices: [a, b] } = setup();
  const note = (name: string) => `# ${name}\n\nSome text.\n`;
  a.fs.put('Notes/one.md', note('one'));
  a.fs.put('Notes/two.md', note('two'));
  await a.sync();
  await b.sync();
  const move = (d: Device, from: string, to: string) => {
    d.fs.files.set(to, d.fs.files.get(from)!);
    d.fs.files.delete(from);
  };
  // one.md: moved on A, edited on B. two.md: moved on B, edited on A.
  move(a, 'Notes/one.md', 'Inbox/one.md');
  b.fs.put('Notes/one.md', note('one') + 'Edited on B.\n');
  move(b, 'Notes/two.md', 'Archive/two.md');
  a.fs.put('Notes/two.md', note('two') + 'Edited on A.\n');
  await a.sync();
  const r = await b.sync();
  await a.sync();
  assert.deepEqual(r.conflictCopies, []);
  assert.equal(r.merged, 2);
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.deepEqual(Object.keys(a.snapshot()).sort(), ['Archive/two.md', 'Inbox/one.md']);
  assert.equal(a.fs.text('Inbox/one.md'), note('one') + 'Edited on B.\n');
  assert.equal(a.fs.text('Archive/two.md'), note('two') + 'Edited on A.\n');
});

test('a note removed here for a move elsewhere, then made again under its old name after the app stopped, is a new note and leaves the moved one as it is', async () => {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  let packsDown = false;
  const net: RemoteStore = {
    get: (key, range) => (packsDown && key.startsWith('pack/') ? Promise.reject(new Error('the network is down')) : mem.get(key, range)),
    put: (key, data, opts) => mem.put(key, data, opts),
    list: (prefix, after) => mem.list(prefix, after),
    delete: (key) => mem.delete(key),
  };
  const [a, b] = ['A', 'B'].map((n) => new Device(n, net, clock, { inlineCommitBytes: 0 }));
  a.fs.put('note.md', 'kept text\n');
  a.fs.put('other.md', 'first\n');
  await a.sync();
  await b.sync();
  // A moves the note and edits another file. B removes the note at its old name, then fails to download the edit.
  a.fs.files.set('Archive/note.md', a.fs.files.get('note.md')!);
  a.fs.files.delete('note.md');
  a.fs.put('other.md', 'second\n');
  await a.sync();
  packsDown = true;
  await assert.rejects(b.sync());
  packsDown = false;
  assert.equal(b.fs.files.has('note.md'), false);
  // The app stops before saving anything else, and a new note is made under the old name before the next sync.
  b.restart();
  b.fs.put('note.md', 'a new note\n');
  await b.sync();
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(a.fs.text('Archive/note.md'), 'kept text\n');
  assert.equal(a.fs.text('note.md'), 'a new note\n');
});

test('a note moved here and edited elsewhere keeps the edit when the sync that took it fails, and another device then makes a note under the new name', async () => {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  let commitsDown = false;
  const net: RemoteStore = {
    get: (key, range) => mem.get(key, range),
    put: (key, data, opts) => (commitsDown && key.startsWith('log/') ? Promise.reject(new Error('the network is down')) : mem.put(key, data, opts)),
    list: (prefix, after) => mem.list(prefix, after),
    delete: (key) => mem.delete(key),
  };
  const [a, b] = ['A', 'B'].map((n) => new Device(n, net, clock, { inlineCommitBytes: 0 }));
  a.fs.put('note.md', 'first line\n');
  await a.sync();
  await b.sync();
  // B moves the note and A edits it. B takes the edit into the moved note, saves its state, and then cannot commit.
  b.fs.files.set('Moved/note.md', b.fs.files.get('note.md')!);
  b.fs.files.delete('note.md');
  a.fs.put('note.md', 'first line\nedited on A\n');
  await a.sync();
  // B has seen A's commit (as a view of history does), so its sync plans the edit first rather than committing at once.
  await b.engine.view();
  commitsDown = true;
  await assert.rejects(b.sync());
  commitsDown = false;
  assert.equal(b.fs.text('Moved/note.md'), 'first line\nedited on A\n');
  // The app stops. Meanwhile A makes a note of its own under the new name.
  b.restart();
  a.fs.put('Moved/note.md', 'made on A\n');
  await a.sync();
  await b.sync();
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  const texts = [...a.fs.files.keys()].map((path) => a.fs.text(path)).sort();
  assert.deepEqual(texts, ['first line\nedited on A\n', 'made on A\n']);
});

test('a move whose new name another device just changed is not committed by halves, so moving the note back keeps it', async () => {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  let loseCommitReply = false;
  const net: RemoteStore = {
    get: (key, range) => mem.get(key, range),
    put: async (key, data, opts) => {
      const ok = await mem.put(key, data, opts);
      if (loseCommitReply && ok && key.startsWith('log/')) {
        loseCommitReply = false;
        throw new Error('the reply was lost');
      }
      return ok;
    },
    list: (prefix, after) => mem.list(prefix, after),
    delete: (key) => mem.delete(key),
  };
  const [a, b] = ['A', 'B'].map((n) => new Device(n, net, clock, { inlineCommitBytes: 0 }));
  const move = (d: Device, from: string, to: string) => {
    d.fs.files.set(to, d.fs.files.get(from)!);
    d.fs.files.delete(from);
  };
  a.fs.put('note.md', 'the note\n');
  a.fs.put('other.md', 'other\n');
  await a.sync();
  await b.sync();
  // A edits other.md. B, not knowing, moves other.md away, moves the note to other.md, and writes a new note. B's commit
  // loses the race to A's; what it commits instead at once, still in the same pass, lands but its reply is lost.
  a.fs.put('other.md', 'other, edited on A\n');
  await a.sync();
  move(b, 'other.md', 'other 2.md');
  move(b, 'note.md', 'other.md');
  b.fs.put('new.md', 'a new note\n');
  loseCommitReply = true;
  await assert.rejects(b.sync());
  // The app stops, and the note is moved back before the next sync.
  b.restart();
  move(b, 'other.md', 'note.md');
  await b.sync();
  await a.sync();
  await b.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(a.fs.text('note.md'), 'the note\n');
  // A's edit follows B's move of other.md.
  assert.deepEqual(Object.keys(a.snapshot()).sort(), ['new.md', 'note.md', 'other 2.md']);
  assert.equal(a.fs.text('other 2.md'), 'other, edited on A\n');
});

test('a move is not followed when it cannot be told which file the note went to, or the move also changed it', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('x.md', 'same text\n');
  a.fs.put('y.md', 'other text\n');
  await a.sync();
  await b.sync();
  // x.md copied to two places and removed on A; y.md moved and changed on A. B edits both at their old names.
  a.fs.put('copy 1.md', 'same text\n');
  a.fs.put('copy 2.md', 'same text\n');
  a.fs.files.delete('x.md');
  a.fs.files.set('z.md', { data: new TextEncoder().encode('other text, changed\n'), mtime: (a.fs.clock += 1000) });
  a.fs.files.delete('y.md');
  b.fs.put('x.md', 'same text\nedited on B\n');
  b.fs.put('y.md', 'other text\nedited on B\n');
  await a.sync();
  const r = await b.sync();
  await a.sync();
  assert.equal(r.merged, 0);
  assert.deepEqual(b.snapshot(), a.snapshot());
  // As before: the edits win at the old names and the other files arrive as they are.
  assert.equal(a.fs.text('x.md'), 'same text\nedited on B\n');
  assert.equal(a.fs.text('y.md'), 'other text\nedited on B\n');
  assert.deepEqual(Object.keys(a.snapshot()).sort(), ['copy 1.md', 'copy 2.md', 'x.md', 'y.md', 'z.md']);
});

test('a moved folder is applied on the other device without downloading it again', async () => {
  const { devices: [a, b], net } = setup();
  for (let i = 0; i < 40; i++) a.fs.put(`old/n${i}.md`, `note ${i}\n`.repeat(50));
  await a.sync();
  await b.sync();
  for (const [path, f] of [...a.fs.files]) {
    a.fs.files.delete(path);
    a.fs.files.set(path.replace('old/', 'new/'), f);
  }
  net.reset();
  await a.sync();
  assert.equal(net.stats.put, 1, 'only the commit is uploaded');
  net.reset();
  const r = await b.sync();
  assert.equal(r.pulled, 40);
  assert.equal(r.deletedLocal, 40);
  assert.equal(net.stats.down < 5000, true, `downloaded ${net.stats.down} bytes`);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a small change to a large file uploads only the chunks around it', async () => {
  const { devices: [a, b], net } = setup();
  const big = random(3_000_000, 5);
  a.fs.put('big.bin', big);
  await a.sync();
  await b.sync();
  const edited = new Uint8Array(big.length + 10);
  edited.set(big.subarray(0, 1_500_000));
  edited.set(big.subarray(1_500_000), 1_500_010);
  a.fs.put('big.bin', edited);
  net.reset();
  await a.sync();
  assert.ok(net.stats.up < 200_000, `uploaded ${net.stats.up} bytes`);
  net.reset();
  await b.sync();
  assert.ok(net.stats.down < 200_000, `downloaded ${net.stats.down} bytes`);
  assert.deepEqual(b.fs.files.get('big.bin')!.data, edited);
});

test('identical content is stored once', async () => {
  const { devices: [a], net } = setup();
  const data = random(200_000, 9);
  a.fs.put('one.bin', data);
  a.fs.put('two.bin', data);
  await a.sync();
  assert.ok(net.stats.up < 230_000, `uploaded ${net.stats.up} bytes`);
});

test('first sync of two devices that already hold the same files transfers no file data', async () => {
  const { devices: [a, b], net } = setup();
  for (const d of [a, b]) {
    d.fs.put('same.md', 'same\n');
    d.fs.put('pic.png', random(100_000, 4));
  }
  b.fs.put('differs.md', 'B version\n');
  a.fs.put('differs.md', 'A version\n');
  await a.sync();
  net.reset();
  const r = await b.sync();
  assert.equal(r.conflictCopies.length, 1);
  assert.ok(net.stats.down < 5000 && net.stats.up < 5000, JSON.stringify(net.stats));
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a sync that would wipe most of the vault is refused unless forced', async () => {
  const { devices: [a, b] } = setup();
  for (let i = 0; i < 30; i++) a.fs.put(`n${i}.md`, `${i}\n`);
  await a.sync();
  await b.sync();
  const saved = new Map(a.fs.files);
  a.fs.files.clear(); // e.g. the vault folder failed to mount
  await assert.rejects(a.sync(), SafetyError);
  a.fs.files = saved;
  await a.sync();
  await b.sync();
  assert.equal(b.fs.files.size, 30);

  a.fs.files.clear();
  await a.sync(true);
  await assert.rejects(b.sync(), SafetyError);
  await b.sync(true);
  assert.equal(b.fs.files.size, 0);
});

test('losing the local state file loses nothing', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('a.md', 'a\n');
  a.fs.put('b.md', 'b\n');
  await a.sync();
  await b.sync();
  b.state.data = null;
  b.restart();
  b.fs.put('b.md', 'b\nmore\n');
  a.fs.put('c.md', 'c\n');
  await a.sync();
  const r = await b.sync();
  assert.equal(r.pulled, 2); // c.md, plus A's b.md while B's own edit moves to a conflict copy
  assert.equal(r.conflictCopies.length, 1);
  await a.sync();
  await b.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.ok(Object.values(a.snapshot()).some((v) => Buffer.from(v, 'base64').toString() === 'b\nmore\n'));
});

test('file names are matched across Unicode normal forms', async () => {
  const { devices: [a, b] } = setup();
  const nfd = 'Tiếng Việt.md'.normalize('NFD');
  a.fs.put(nfd, 'xin chào\n');
  await a.sync();
  await b.sync();
  assert.equal(b.fs.text('Tiếng Việt.md'.normalize('NFC')), 'xin chào\n');
  b.fs.put('Tiếng Việt.md'.normalize('NFC'), 'xin chào\ntạm biệt\n');
  await b.sync();
  await a.sync();
  assert.equal(a.fs.files.size, 1);
  assert.equal(a.fs.text(nfd), 'xin chào\ntạm biệt\n');
});

test('excluded and oversized files stay local', async () => {
  const { devices: [a, b] } = setup(['A', 'B'], { exclude: ['.obsidian/workspace*.json', 'private/'], maxFileSizeMB: 1 });
  a.fs.put('.obsidian/workspace.json', '{}');
  a.fs.put('.obsidian/app.json', '{}');
  a.fs.put('private/diary.md', 'x');
  a.fs.put('huge.bin', new Uint8Array(2 << 20));
  await a.sync();
  await b.sync();
  assert.deepEqual(Object.keys(b.snapshot()), ['.obsidian/app.json']);
});

test('a new device starts from a snapshot instead of replaying the whole log', async () => {
  const { devices: [a], net, clock } = setup(['A'], { snapshotEvery: 10 });
  for (let i = 0; i < 35; i++) {
    a.fs.put(`n${i % 7}.md`, `rev ${i}\n`);
    await a.sync();
  }
  const c = new Device('C', net, clock, { snapshotEvery: 10 });
  net.reset();
  await c.sync();
  assert.deepEqual(c.snapshot(), a.snapshot());
  assert.ok(net.stats.get < 20, `${net.stats.get} GETs`);
});

test('history lists versions and an old one can be read back', async () => {
  const { devices: [a], clock } = setup();
  for (const text of ['v1\n', 'v2\n', 'v3\n']) {
    a.fs.put('n.md', text);
    await a.sync();
    clock.now += 60_000;
  }
  a.fs.files.delete('n.md');
  await a.sync();
  const versions = await a.engine.history('n.md');
  assert.deepEqual(versions.map((v) => v.seq), [4, 3, 2, 1]);
  assert.equal(versions[0].entry, null);
  assert.equal(new TextDecoder().decode(await a.engine.readVersion(versions[2].entry!)), 'v2\n');
});

test('history includes the version that was current when the retention window began', async () => {
  const { devices: [a], clock } = setup(['A'], { snapshotEvery: 2, retentionDays: 30 });
  a.fs.put('n.md', 'old text\n');
  a.fs.put('other.md', 'x\n');
  await a.sync();
  a.fs.put('other.md', 'y\n');
  await a.sync();
  clock.now += 40 * DAY;
  a.fs.put('n.md', 'edited today\n');
  await a.sync();
  const versions = await a.engine.history('n.md');
  assert.deepEqual(versions.map((v) => v.seq), [3, 1]);
  await a.engine.gc();
  assert.equal(new TextDecoder().decode(await a.engine.readVersion(versions[1].entry!)), 'old text\n');
});

test('cleanup removes only data that no version inside the retention window needs', async () => {
  const { devices: [a, b], mem, clock } = setup(['A', 'B'], { snapshotEvery: 2, retentionDays: 7, packMaxBlobBytes: 4096, inlineCommitBytes: 0 });
  a.fs.put('keep.md', 'keep\n');
  a.fs.put('old.bin', random(300_000, 1));
  await a.sync();
  clock.now += DAY;
  a.fs.put('old.bin', random(300_000, 2));
  await a.sync();
  const packs = () => [...mem.objects.keys()].filter((k) => k.startsWith('pack/')).length;
  const before = packs();

  assert.equal((await a.engine.gc()).packsDeleted, 0, 'the first version is still inside the window');
  clock.now += 3 * DAY;
  a.fs.put('later.md', 'later\n');
  await a.sync();
  a.fs.put('later.md', 'later 2\n');
  await a.sync(); // commit 4 writes a snapshot that will become the floor
  clock.now += 10 * DAY;
  const r = await a.engine.gc();
  assert.ok(r.packsDeleted >= 1 && r.bytesFreed >= 300_000, JSON.stringify(r));
  assert.ok(packs() < before + 2);

  await b.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());

  a.fs.put('fresh.bin', random(10_000, 3));
  await a.sync();
  const fresh = (await a.engine.view()).st.remote.get('fresh.bin')!.chunks.map((c) => `pack/${c.pack}`);
  a.fs.files.delete('fresh.bin');
  await a.sync();
  // The cleanup above copied the current data of the small packs into one; the next frees the old ones.
  assert.ok(r.packsCombined >= 2, JSON.stringify(r));
  assert.equal((await a.engine.gc()).packsDeleted, r.packsCombined, 'recent packs are never collected');
  assert.ok(fresh.every((k) => mem.objects.has(k)));
});

test('remote corruption is detected, not written into the vault', async () => {
  const { devices: [a, b], mem } = setup(['A', 'B'], { inlineCommitBytes: 0 });
  a.fs.put('n.md', 'important\n'.repeat(100));
  await a.sync();
  for (const [key, o] of mem.objects) if (key.startsWith('pack/')) o.data[o.data.length >> 1] ^= 0xff;
  const r = await b.sync();
  assert.deepEqual(r.errors.map((e) => e.path), ['n.md']);
  assert.match(r.errors[0].message, /authentication/);
  assert.equal(b.fs.files.size, 0);
});

test('a wrong passphrase is reported as such', async () => {
  const { devices: [a], net, clock } = setup();
  a.fs.put('n.md', 'x');
  await a.sync();
  const b = new Device('B', net, clock);
  (b as unknown as { engine: unknown }).engine = new (await import('../src/core/engine.ts')).SyncEngine({
    fs: b.fs, store: net, stateStore: b.state, passphrase: 'not it', config: b.config,
  });
  await assert.rejects(b.sync(), /Wrong passphrase/);
});

test('three devices committing at once all converge', async () => {
  const { devices } = setup(['A', 'B', 'C']);
  const [a, b, c] = devices;
  a.fs.put('shared.md', 'top\n\nmiddle\n\nbottom\n');
  await a.sync();
  await Promise.all([b.sync(), c.sync()]);
  a.fs.put('a.md', 'a\n');
  b.fs.put('b.md', 'b\n');
  c.fs.put('c.md', 'c\n');
  a.fs.put('shared.md', 'TOP\n\nmiddle\n\nbottom\n');
  c.fs.put('shared.md', 'top\n\nmiddle\n\nBOTTOM\n');
  await Promise.all(devices.map((d) => d.sync()));
  for (let i = 0; i < 2; i++) for (const d of devices) await d.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.deepEqual(c.snapshot(), a.snapshot());
  assert.equal(a.fs.text('shared.md'), 'TOP\n\nmiddle\n\nBOTTOM\n');
  assert.equal(a.fs.files.size, 4);
});

test('a commit whose confirmation is lost is recognised as our own, not as a conflict', async () => {
  const { devices: [a, b], net } = setup();
  a.fs.put('n.md', 'one\n');
  await a.sync();
  await b.sync();
  const put = net.put.bind(net);
  let lied = false;
  net.put = async (key, data, opts) => {
    const ok = await put(key, data, opts);
    if (ok && opts?.ifNoneMatch && key.startsWith('log/') && !lied) {
      lied = true;
      return false; // stored, but the caller is told it was not (a retried request after a dropped reply)
    }
    return ok;
  };
  a.fs.put('n.md', 'one\ntwo\n');
  a.fs.put('new.md', 'new\n');
  const r = await a.sync();
  assert.ok(lied);
  assert.deepEqual(r.conflictCopies, []);
  assert.deepEqual(r.errors, []);
  await b.sync();
  await a.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.deepEqual(Object.keys(a.snapshot()), ['n.md', 'new.md']);
  assert.equal(b.fs.text('n.md'), 'one\ntwo\n');
});

test('a file that was only touched does not stop remote changes from arriving', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('n.md', 'one\n');
  await a.sync();
  await b.sync();
  a.fs.put('other.md', 'from A\n');
  await a.sync();
  b.fs.put('n.md', 'one\n'); // same content, new timestamp
  const r = await b.sync();
  assert.equal(r.pushed, 0);
  assert.equal(b.fs.text('other.md'), 'from A\n');
});

test('history reaches past thousands of commits using one request per snapshot interval', async () => {
  const { devices: [a], net, clock } = setup(['A'], { snapshotEvery: 20, retentionDays: 30 });
  a.fs.put('target.md', 'first\n');
  await a.sync();
  for (let i = 0; i < 2500; i++) {
    clock.now += 60_000;
    a.fs.put(i === 1200 ? 'target.md' : `other${i % 5}.md`, `rev ${i}\n`);
    await a.sync();
  }
  net.reset();
  const versions = await a.engine.history('target.md');
  assert.deepEqual(versions.map((v) => v.seq), [1202, 1]);
  assert.equal(new TextDecoder().decode(await a.engine.readVersion(versions[1].entry!)), 'first\n');
  assert.ok(net.stats.get < 200, `${net.stats.get} requests for 2,501 commits`);

  clock.now += 29 * DAY;
  assert.deepEqual((await a.engine.history('target.md')).map((v) => v.seq), [1202, 1], 'the first version was still current inside the window');
  clock.now += 2 * DAY;
  assert.deepEqual((await a.engine.history('target.md')).map((v) => v.seq), [1202], 'versions replaced before the retention window are not offered');
});

test('the passphrase can be changed without re-uploading anything', async () => {
  const { devices: [a, b], net, clock } = setup();
  a.fs.put('n.md', 'x\n');
  await a.sync();
  await b.sync();
  net.reset();
  await a.engine.changePassphrase('new passphrase');
  assert.equal(net.stats.put, 1);
  a.fs.put('n.md', 'x\ny\n');
  await a.sync();

  const { SyncEngine } = await import('../src/core/engine.ts');
  const fresh = (passphrase: string) => {
    const d = new Device('C', net, clock);
    d.engine = new SyncEngine({ fs: d.fs, store: net, stateStore: d.state, passphrase, config: d.config });
    return d;
  };
  await assert.rejects(fresh('test passphrase').sync(), /Wrong passphrase/);
  const c = fresh('new passphrase');
  await c.sync();
  assert.equal(c.fs.text('n.md'), 'x\ny\n');
  // A device that was already running keeps working with the key it holds.
  await b.sync();
  assert.equal(b.fs.text('n.md'), 'x\ny\n');
});

test('checking for remote changes is one tiny request and no local work', async () => {
  const { devices: [a, b], net } = setup();
  a.fs.put('n.md', 'x\n');
  await a.sync();
  await b.sync();
  net.reset();
  assert.equal(await b.engine.remoteChanged(), false);
  assert.deepEqual([net.stats.get, net.stats.down], [1, 0]);
  a.fs.put('n.md', 'x\ny\n');
  await a.sync();
  net.reset();
  assert.equal(await b.engine.remoteChanged(), true);
  assert.ok(net.stats.down <= 1);
});

test('progress is reported for uploads and downloads', async () => {
  const { devices: [a, b], net, clock } = setup();
  for (let i = 0; i < 25; i++) a.fs.put(`n${i}.md`, `${i}\n`);
  const seen: string[] = [];
  const { SyncEngine } = await import('../src/core/engine.ts');
  for (const d of [a, b]) {
    d.engine = new SyncEngine({
      fs: d.fs, store: net, stateStore: d.state, passphrase: 'test passphrase', config: d.config, now: () => clock.now,
      onProgress: (p) => seen.push(`${p.phase} ${p.done}/${p.total}`),
    });
    await d.sync();
  }
  assert.ok(seen.includes('upload 25/25') && seen.includes('download 25/25'), seen.slice(-3).join(', '));
});

test('a file that cannot be read is reported once', async () => {
  const { devices: [a] } = setup(['A']);
  a.fs.put('ok.md', 'ok\n');
  await a.sync();
  a.fs.put('locked.md', 'locked\n');
  const read = a.fs.read.bind(a.fs);
  a.fs.read = async (path) => {
    if (path === 'locked.md') throw new Error('EACCES: permission denied');
    return read(path);
  };
  const r = await a.sync();
  assert.deepEqual(r.errors, [{ path: 'locked.md', message: 'EACCES: permission denied' }]);
});

test('download progress never counts past its total', async () => {
  const { devices: [a, b], net, clock } = setup();
  a.fs.put('pic.bin', random(5000, 1));
  await a.sync();
  await b.sync();
  a.fs.put('pic.bin', random(5000, 2));
  b.fs.put('pic.bin', random(5000, 3));
  await a.sync();
  const seen: { done: number; total: number }[] = [];
  b.engine = new SyncEngine({
    fs: b.fs, store: net, stateStore: b.state, passphrase: 'test passphrase', config: b.config, now: () => clock.now,
    onProgress: (p) => p.phase === 'download' && seen.push(p),
  });
  assert.equal((await b.sync()).conflictCopies.length, 1);
  assert.ok(seen.length > 0);
  for (const p of seen) assert.ok(p.done <= p.total, `${p.done} of ${p.total}`);
});

test('a file that grows past the size limit is reported, not deleted from other devices', async () => {
  const { devices: [a, b] } = setup(['A', 'B'], { maxFileSizeMB: 1 });
  a.fs.put('video.bin', random(500_000, 1));
  await a.sync();
  await b.sync();
  a.fs.put('video.bin', random(2 << 20, 2));
  const r = await a.sync();
  assert.deepEqual(r.tooLarge, ['video.bin']);
  assert.equal(r.deletedRemote, 0);
  await b.sync();
  assert.ok(b.fs.files.has('video.bin'), 'the other device keeps its copy');
});

test('a remote file over this device\'s size limit is reported as not synced here', async () => {
  const { devices: [a], net, clock } = setup(['A'], { maxFileSizeMB: 0 });
  a.fs.put('big.bin', random(2 << 20, 3));
  a.fs.put('note.md', 'hi\n');
  await a.sync();
  const b = new Device('B', net, clock, { maxFileSizeMB: 1 });
  const r = await b.sync();
  assert.deepEqual(r.tooLarge, ['big.bin']);
  assert.ok(!b.fs.files.has('big.bin'));
  assert.ok(b.fs.files.has('note.md'));
});

test('after a paused mass delete, keeping all files brings them back on both sides', async () => {
  const { devices: [a, b] } = setup();
  for (let i = 0; i < 30; i++) a.fs.put(`n${i}.md`, `${i}\n`);
  await a.sync();
  await b.sync();

  a.fs.files.clear(); // deleted here by mistake
  await assert.rejects(a.sync(), SafetyError);
  assert.equal(await a.engine.keepAllFiles(), 30);
  await a.sync();
  assert.equal(a.fs.files.size, 30);

  a.fs.files.clear();
  await a.sync(true); // deleted on purpose there, but this device wants to keep them
  await assert.rejects(b.sync(), SafetyError);
  assert.equal(await b.engine.keepAllFiles(), 30);
  await b.sync();
  assert.equal(b.fs.files.size, 30);
  await a.sync();
  assert.equal(a.fs.files.size, 30);
});

test('keeping all files counts the files over the download limit, which stay in storage: they are listed as left only afterwards', async () => {
  const { devices: [a] } = setup(['A'], { deferAboveMB: 1 });
  for (let i = 0; i < 30; i++) a.fs.put(`n${i}.md`, `${i}\n`);
  a.fs.put('big1.bin', random(1_200_000, 1));
  a.fs.put('big2.bin', random(1_300_000, 2));
  await a.sync();
  assert.deepEqual(await a.engine.deferred(), []);

  a.fs.files.clear();
  await assert.rejects(a.sync(), SafetyError);
  assert.equal(await a.engine.keepAllFiles(), 32);
  assert.deepEqual((await a.engine.deferred()).map((f) => f.path), ['big1.bin', 'big2.bin']);
  await a.sync();
  assert.equal(a.fs.files.size, 30, 'the two over the limit are not copied back');
});

test('a commit lists its files in the order they were planned, whichever is prepared first', async () => {
  const { devices: [a] } = setup(['A']);
  for (const name of ['a.bin', 'b.bin', 'c.bin']) a.fs.put(name, random(20_000, name.charCodeAt(0)));
  const read = a.fs.read.bind(a.fs);
  const delay: Record<string, number> = { 'a.bin': 30, 'b.bin': 15, 'c.bin': 0 };
  a.fs.read = async (path) => {
    await new Promise((r) => setTimeout(r, delay[path] ?? 0));
    return read(path);
  };
  await a.sync();
  const { repo } = await a.engine.view();
  assert.deepEqual((await repo.readCommit(1))!.changes.map((c) => c.path), ['a.bin', 'b.bin', 'c.bin']);
});

test('the delete limit is the larger of a count and a share of the files last synced', () => {
  const cfg = { maxDeleteCount: 10, maxDeleteFraction: 0.5 };
  assert.equal(deleteLimit(13, cfg), 10);
  assert.equal(deleteLimit(45, cfg), 22.5);
  assert.equal(deleteLimit(0, { maxDeleteCount: 3, maxDeleteFraction: 2 }), 3);
});

async function thirty() {
  const env = setup(['A', 'B', 'C']);
  const [a, b, c] = env.devices;
  for (let i = 0; i < 30; i++) a.fs.put(`n${i}.md`, `${i}\n`);
  await a.sync();
  await b.sync();
  await c.sync();
  return { ...env, a, b, c };
}

const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `n${from + i}.md`);

test('deletions the user confirmed get past the guard, here and on other devices', async () => {
  const { a, b } = await thirty();
  const restored = names(0, 20);
  for (const p of [...restored, 'n20.md', 'n21.md']) a.fs.files.delete(p);
  const r = await a.engine.sync({ allowDeletes: restored });
  assert.equal(r.deletedRemote, 22);
  const got = await b.sync();
  assert.equal(got.deletedLocal, 22);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('deletions nobody confirmed still count in full, beside confirmed ones and from other devices', async () => {
  const { a, b, c } = await thirty();
  for (const p of names(0, 21)) a.fs.files.delete(p);
  const e = await a.engine.sync({ allowDeletes: names(0, 5) }).then(() => assert.fail('expected a refusal'), (x: unknown) => x);
  assert.ok(e instanceof SafetyError);
  assert.deepEqual([e.localDeletes, e.remoteDeletes], [0, 16], 'only the deletions nobody confirmed are counted and reported');
  assert.equal((await b.sync()).deletedLocal, 0, 'nothing was deleted');

  // A restore on A, while C deletes many others without asking: B pauses for C's only.
  for (const [p, f] of b.fs.files) a.fs.files.set(p, f);
  await a.sync();
  for (const p of names(0, 10)) a.fs.files.delete(p);
  await a.engine.sync({ allowDeletes: names(0, 10) });
  await c.sync();
  for (const p of names(10, 26)) c.fs.files.delete(p);
  await c.sync(true);
  const paused = await b.sync().then(() => assert.fail('expected a refusal'), (x: unknown) => x);
  assert.ok(paused instanceof SafetyError);
  assert.deepEqual([paused.localDeletes, paused.remoteDeletes], [16, 0]);
  assert.equal((await b.sync(true)).deletedLocal, 26);
});

test('a refused sync names the files it would have deleted, as this device spells them, with the commit that deleted each where it was just read', async () => {
  const { a, b, c, clock } = await thirty();
  const spelled = 'Tiếng Việt.md'.normalize('NFD');
  a.fs.put(spelled, 'x\n');
  await a.sync();
  await b.sync();
  const vi = spelled.normalize('NFC');
  const f = b.fs.files.get(vi)!;
  b.fs.files.delete(vi);
  b.fs.files.set(spelled, f); // kept under the other form, as macOS may
  await b.sync();
  await c.sync();

  for (const p of [...names(0, 15), spelled]) a.fs.files.delete(p);
  clock.now += 60_000;
  await a.sync(true);
  clock.now += 60_000;
  for (const p of names(15, 20)) c.fs.files.delete(p);
  await c.sync(true);
  const paused = await b.sync().then(() => assert.fail('expected a refusal'), (x: unknown) => x);
  assert.ok(paused instanceof SafetyError);
  assert.deepEqual([paused.localDeletes, paused.remoteDeletes, paused.files.there], [21, 0, []]);
  assert.deepEqual(paused.files.here.map((x) => x.path).sort(), [...names(0, 20), spelled].sort());
  const by = new Map(paused.files.here.map((x) => [x.path, x.by && [x.by.device, x.by.time]]));
  assert.deepEqual([by.get('n3.md'), by.get(spelled), by.get('n17.md')], [['A', clock.now - 60_000], ['A', clock.now - 60_000], ['C', clock.now]]);

  const again = await b.sync().then(() => assert.fail('expected a refusal'), (x: unknown) => x);
  assert.deepEqual((again as SafetyError).files, paused.files, 'the same after another try');
  b.restart();
  const later = await b.sync().then(() => assert.fail('expected a refusal'), (x: unknown) => x);
  assert.deepEqual((later as SafetyError).files, paused.files, 'and after the app was started again, which reads the commits anew');
});

test('a refused sync names what it would have deleted from storage, without the deletions the user confirmed', async () => {
  const { a } = await thirty();
  for (const p of names(0, 21)) a.fs.files.delete(p);
  const e = await a.engine.sync({ allowDeletes: names(0, 5) }).then(() => assert.fail('expected a refusal'), (x: unknown) => x);
  assert.ok(e instanceof SafetyError);
  assert.deepEqual([e.files.here, [...e.files.there].sort()], [[], names(5, 21).sort()]);
  assert.deepEqual(new SafetyError(0, 106).files, { here: [], there: [] });
});

test('only deletions the sync finds and was told of are marked, in a commit of their own', async () => {
  const { a, b } = await thirty();
  for (const p of names(0, 20)) a.fs.files.delete(p);
  a.fs.files.delete('n29.md');
  a.fs.put('n28.md', 'edited\n');
  const r = await a.engine.sync({ allowDeletes: [...names(0, 20), 'n25.md', 'never existed.md'] });
  assert.deepEqual([r.deletedRemote, r.pushed], [21, 1]);
  const { repo, st } = await a.engine.view();
  assert.ok(st.remote.has('n25.md'), 'named, but still there: not deleted');
  const commits = await Promise.all([2, 3].map((seq) => repo.readCommit(seq)));
  const marked = commits.filter((c) => c!.confirmed);
  assert.equal(marked.length, 1);
  assert.deepEqual(marked[0]!.changes.map((c) => [c.path, c.entry]), names(0, 20).map((p) => [p, null]));
  const other = commits.find((c) => !c!.confirmed)!;
  assert.deepEqual(other.changes.map((c) => [c.path, !!c.entry]).sort(), [['n28.md', true], ['n29.md', false]]);
  await b.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a device that restarts before it could delete confirmed files still does not count them', async () => {
  const { a, b } = await thirty();
  for (const p of names(0, 20)) a.fs.files.delete(p);
  a.fs.put('n25.md', 'restored version\n');
  await a.engine.sync({ allowDeletes: names(0, 20) });
  const remove = b.fs.remove.bind(b.fs);
  b.fs.remove = async () => {
    throw new Error('EBUSY');
  };
  const r = await b.sync();
  assert.deepEqual([r.pulled, r.deletedLocal, r.errors.length], [1, 0, 20]);
  b.fs.remove = remove;
  b.restart();
  assert.equal((await b.sync()).deletedLocal, 20);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a sync writes the state file once, and not at all when nothing changed', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('a.md', 'a\n');
  await a.sync();
  await b.sync();
  const saves = (d: typeof a) => {
    let n = 0;
    const save = d.state.save.bind(d.state);
    d.state.save = async (data) => {
      n++;
      return save(data);
    };
    return () => n;
  };
  const [savedA, savedB] = [saves(a), saves(b)];
  await a.sync();
  assert.equal(savedA(), 0, 'nothing to do');
  a.fs.put('a.md', 'a\nb\n');
  a.fs.put('c.md', 'c\n');
  await a.sync();
  assert.equal(savedA(), 1, 'one commit');
  await b.sync();
  assert.equal(savedB(), 1, 'two files received');
  b.fs.put('a.md', 'a\nb\nfrom B\n');
  a.fs.put('a.md', 'from A\na\nb\n');
  await a.sync();
  await b.sync();
  assert.equal(savedB(), 2, 'a merge received and sent: once, after its commit');
});

test('a commit whose reply is lost is taken as this device\'s own at once, with no second pass', async () => {
  const clock = { now: 1_800_000_000_000 };
  const l = lossy(new MemoryStore(() => clock.now));
  const [a, b] = ['A', 'B'].map((n) => new Device(n, l.store, clock));
  a.fs.put('n.md', 'one\n');
  await a.sync();
  await b.sync();
  a.fs.put('n.md', 'one\ntwo\n');
  l.lose((key) => key.startsWith('log/'));
  const r = await a.sync();
  assert.ok(!l.armed, 'the reply was lost');
  assert.deepEqual([r.rounds, r.commits, r.pushed, r.conflictCopies], [1, 1, 1, []]);
  await b.sync();
  assert.equal(b.fs.text('n.md'), 'one\ntwo\n');
});

test('a download writes notes first, then the other files smallest first', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('big.png', random(300_000, 1));
  a.fs.put('small.pdf', random(5_000, 2));
  for (let i = 0; i < 5; i++) a.fs.put(`n${i}.md`, `note ${i}\n`);
  a.fs.put('board.canvas', '{}');
  await a.sync();
  const order: string[] = [];
  const write = b.fs.write.bind(b.fs);
  b.fs.write = (path, data, mtime) => {
    order.push(path);
    return write(path, data, mtime);
  };
  assert.equal((await b.sync()).pulled, 8);
  assert.deepEqual(order, ['board.canvas', 'n0.md', 'n1.md', 'n2.md', 'n3.md', 'n4.md', 'small.pdf', 'big.png']);
});

/** Notes, and attachments enough for more than one batch to download: mostly zeros, so storage holds little of them. */
function fillForBatches(d: Device): void {
  for (let i = 0; i < 20; i++) d.fs.put(`notes/n${i}.md`, `note ${i}\n`);
  for (let i = 0; i < 9; i++) {
    const data = new Uint8Array(4 << 20);
    data[0] = i + 1;
    d.fs.put(`att/${i}.bin`, data);
  }
}

/**
 * Syncs `d` until it writes the last attachment, where the app is suspended for good, as iOS may; each file before it
 * takes a second to write. Then restarts `d` on the state it saved.
 */
async function cutShort(d: Device, clock: { now: number }): Promise<void> {
  const write = d.fs.write.bind(d.fs);
  let suspended!: () => void;
  const stopped = new Promise<void>((resolve) => (suspended = resolve));
  d.fs.write = (path, data, mtime) => {
    clock.now += 1000;
    if (path !== 'att/8.bin') return write(path, data, mtime);
    suspended();
    return new Promise(() => {});
  };
  void d.sync();
  await stopped;
  d.fs.write = write;
  d.restart();
}

test('a download cut short resumes where it stopped, without reading back or downloading again what it wrote', async () => {
  const { devices: [a, b], clock } = setup();
  fillForBatches(a);
  await a.sync();
  await cutShort(b, clock);

  const { read, write } = { read: b.fs.read.bind(b.fs), write: b.fs.write.bind(b.fs) };
  const seen: string[] = [];
  b.fs.read = (path) => {
    seen.push(`read ${path}`);
    return read(path);
  };
  b.fs.write = (path, data, mtime) => {
    seen.push(`write ${path}`);
    return write(path, data, mtime);
  };
  const r = await b.sync();
  assert.deepEqual(seen, ['write att/8.bin']);
  assert.deepEqual([r.pulled, r.merged, r.conflictCopies, r.errors], [1, 0, [], []]);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a state saved with a key this version does not know still loads', async () => {
  const { devices: [a] } = setup(['A']);
  a.fs.put('n.md', 'x\n');
  await a.sync();
  const saved = JSON.parse(a.state.data!) as Record<string, unknown>;
  const st = LocalState.parse(JSON.stringify({ ...saved, n: 1 }));
  assert.deepEqual([st.synced.size, st.remote.size, st.lastSeq], [1, 1, LocalState.parse(a.state.data!).lastSeq]);
});

test('a base edited on two devices merges by lines, and the same line changed on both keeps both versions', async () => {
  const { devices: [a, b] } = setup();
  const base = 'filters:\n  and:\n    - file.inFolder("Projects")\nviews:\n  - type: table\n    name: Table\n';
  a.fs.put('Projects.base', base);
  a.fs.put('Other.base', base);
  await a.sync();
  await b.sync();
  a.fs.put('Projects.base', base.replace('name: Table', 'name: Projects table'));
  b.fs.put('Projects.base', base.replace('file.inFolder("Projects")', 'file.inFolder("Work")'));
  a.fs.put('Other.base', base.replace('name: Table', 'name: Mine'));
  b.fs.put('Other.base', base.replace('name: Table', 'name: Yours'));
  await a.sync();
  const r = await b.sync();
  await a.sync();
  assert.equal(r.merged, 1);
  assert.equal(r.conflictCopies.length, 1);
  assert.equal(a.fs.text('Projects.base'), base.replace('name: Table', 'name: Projects table').replace('file.inFolder("Projects")', 'file.inFolder("Work")'));
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('a download that left an empty file, recorded as fine by an older version, is downloaded again and never sent', async () => {
  const { devices: [a, b] } = setup();
  a.fs.put('note.md', 'line one\nline two\n');
  a.fs.put('other.md', 'other\n');
  await a.sync();

  // The write reports success and leaves nothing, once.
  const write = b.fs.write.bind(b.fs);
  b.fs.write = (path, data, mtime) => write(path, path === 'note.md' ? new Uint8Array() : data, mtime);
  await b.sync();
  b.fs.write = write;
  assert.equal(b.fs.text('note.md'), '');

  for (const restart of [true, false]) {
    if (restart) b.restart();
    const r = await b.sync();
    assert.deepEqual([r.pulled, r.pushed, r.conflictCopies.length, r.errors.length], restart ? [1, 0, 0, 0] : [0, 0, 0, 0]);
    assert.equal(b.fs.text('note.md'), 'line one\nline two\n');
  }
  await a.sync();
  assert.equal(a.fs.text('note.md'), 'line one\nline two\n');

  // A note the user emptied is an edit like any other.
  b.fs.put('other.md', '');
  assert.equal((await b.sync()).pushed, 1);
  assert.equal((await b.sync()).pulled, 0);
  await a.sync();
  assert.equal(a.fs.text('other.md'), '');
});

test('a file only touched locally takes remote edits and deletions cleanly, even when non-optimistic or binary', async () => {
  const { devices: [a, b] } = setup(['A', 'B'], { conflictStrategy: 'copy' });
  const orig = random(300_000, 11);
  const edited = random(300_000, 12);
  a.fs.put('photo.png', orig);
  a.fs.put('note.md', 'original\n');
  a.fs.put('doomed.md', 'gone soon\n');
  await a.sync();
  await b.sync();

  a.fs.put('photo.png', edited);
  a.fs.put('note.md', 'updated on A\n');
  a.fs.files.delete('doomed.md');
  await a.sync();

  // Bring B past the optimistic path (as after a poll/view) and touch all three files with identical bytes.
  await b.engine.view();
  b.fs.put('photo.png', orig);
  b.fs.put('note.md', 'original\n');
  b.fs.put('doomed.md', 'gone soon\n');
  const r = await b.sync();
  await a.sync();
  assert.deepEqual(r.conflictCopies, []);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(b.fs.files.get('photo.png')!.data, edited);
  assert.equal(b.fs.text('note.md'), 'updated on A\n');
  assert.equal(b.fs.files.has('doomed.md'), false);
  assert.deepEqual(b.snapshot(), a.snapshot());
});

test('move+edit under CAS race, concurrent move to the same target with edits, and folder rename with a new file all resolve cleanly', async () => {
  const { devices: [a, b] } = setup();
  const shared = 'shared content in two files\n';
  a.fs.put('old/note.md', shared);
  a.fs.put('backup/copy.md', shared);
  a.fs.put('Inbox/idea.md', '# Idea\n\nSection 1\n\nSection 2\n');
  a.fs.put('Projects/Alpha/one.md', 'one\n');
  a.fs.put('Projects/Alpha/two.md', 'two\n');
  await a.sync();
  await b.sync();

  // 1. A edits old/note.md and commits; B moves old/note.md -> new/note.md (optimistic CAS race with live shared chunk).
  a.fs.put('old/note.md', `${shared}edited on A\n`);
  // 2. Both move Inbox/idea.md -> Projects/idea.md and edit different sections.
  a.fs.files.delete('Inbox/idea.md');
  a.fs.put('Projects/idea.md', '# Idea\n\nSection 1 A\n\nSection 2\n');
  // 3. A renames folder Projects/Alpha -> Archive/Alpha; B adds a new file under Projects/Alpha.
  a.fs.files.set('Archive/Alpha/one.md', a.fs.files.get('Projects/Alpha/one.md')!);
  a.fs.files.delete('Projects/Alpha/one.md');
  a.fs.files.set('Archive/Alpha/two.md', a.fs.files.get('Projects/Alpha/two.md')!);
  a.fs.files.delete('Projects/Alpha/two.md');
  await a.sync();

  b.fs.files.set('new/note.md', b.fs.files.get('old/note.md')!);
  b.fs.files.delete('old/note.md');
  b.fs.files.delete('Inbox/idea.md');
  b.fs.put('Projects/idea.md', '# Idea\n\nSection 1\n\nSection 2 B\n');
  b.fs.put('Projects/Alpha/three.md', 'three\n');

  const r = await b.sync();
  await a.sync();
  await b.sync();
  assert.deepEqual(r.conflictCopies, []);
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.deepEqual(Object.keys(a.snapshot()).sort(), [
    'Archive/Alpha/one.md',
    'Archive/Alpha/three.md',
    'Archive/Alpha/two.md',
    'Projects/idea.md',
    'backup/copy.md',
    'new/note.md',
  ]);
  assert.equal(a.fs.text('new/note.md'), `${shared}edited on A\n`);
  assert.equal(a.fs.text('Projects/idea.md'), '# Idea\n\nSection 1 A\n\nSection 2 B\n');
});

test('folder-rename following handles edited files in the renamed folder, and never hijacks Inbox filing or root moves', async () => {
  const { devices: [a, b] } = setup();
  // Case 1: Projects/Beta has 1 file that A moves to Archive/Beta while B edits it AND adds a second file.
  a.fs.put('Projects/Beta/one.md', 'beta one\n');
  // Case 2: Inbox/receipt.md filed into existing Finance/ folder, and Single/solo.md moved to vault root.
  a.fs.put('Inbox/receipt.md', 'receipt\n');
  a.fs.put('Finance/2025.md', 'budget\n');
  a.fs.put('Single/solo.md', 'solo\n');
  // Case 3: Deleted empty-frontmatter Old/index.md must not act as base for unrelated New/index.md notes.
  a.fs.put('Old/index.md', '---\ntags: [old]\n---\n');
  await a.sync();
  await b.sync();

  a.fs.files.set('Archive/Beta/one.md', a.fs.files.get('Projects/Beta/one.md')!);
  a.fs.files.delete('Projects/Beta/one.md');
  a.fs.files.set('Finance/receipt.md', a.fs.files.get('Inbox/receipt.md')!);
  a.fs.files.delete('Inbox/receipt.md');
  a.fs.files.set('solo.md', a.fs.files.get('Single/solo.md')!);
  a.fs.files.delete('Single/solo.md');
  a.fs.files.delete('Old/index.md');
  a.fs.put('New/index.md', '---\nauthor: Alice\n---\nDraft A\n');
  await a.sync();

  b.fs.put('Projects/Beta/one.md', 'beta one\nedited on B\n');
  b.fs.put('Projects/Beta/two.md', 'beta two\n');
  b.fs.put('Inbox/groceries.md', 'milk\n');
  b.fs.put('Single/other.md', 'stay in Single\n');
  b.fs.files.delete('Old/index.md');
  b.fs.put('New/index.md', '---\ntopic: Tech\n---\nDraft B\n');

  const r = await b.sync();
  await a.sync();
  await b.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  // Beta's new file followed the renamed folder even though one.md was also edited on B.
  assert.equal(a.fs.text('Archive/Beta/one.md'), 'beta one\nedited on B\n');
  assert.equal(a.fs.text('Archive/Beta/two.md'), 'beta two\n');
  // Inbox filing into existing Finance/ and move to vault root did NOT hijack unrelated new files.
  assert.equal(a.fs.text('Inbox/groceries.md'), 'milk\n');
  assert.equal(a.fs.text('Single/other.md'), 'stay in Single\n');
  // Unrelated New/index.md notes conflicted safely instead of using Old/index.md's --- fences as a fake base.
  assert.equal(r.conflictCopies.length, 1);
  assert.match(r.conflictCopies[0], /^New\/index \(conflict B \d{8}-\d{6}\)\.md$/);
});

test('concurrent same-target move with conflicting EOF edit creates a conflict copy, and new .base files never splice invalid YAML', async () => {
  const { devices: [a, b, c] } = setup(['A', 'B', 'C']);
  a.fs.put('Inbox/plan.md', '# Q4 Plan\n## Goals\nShip v1\n## Owner\nAlice\n');
  a.fs.put('Projects/Alpha/one.md', 'alpha one\n');
  a.fs.put('Other/copy.md', 'duplicate payload\n');
  await a.sync();
  await b.sync();
  await c.sync();

  // 1. Both move Inbox/plan.md -> Projects/plan.md with conflicting EOF edit: must NOT fall through to mergeAdded.
  a.fs.files.delete('Inbox/plan.md');
  a.fs.put('Projects/plan.md', '# Q4 Plan\n## Goals\nShip v1\n## Owner\nBob\n');
  // 2. Both independently create Projects.base with incompatible YAML indentation: must conflict rather than splice.
  a.fs.put('Projects.base', 'views:\n  - type: table\n    name: Table\nformulas:\n  age: "now()"\n');
  // 3. A renames Projects/Alpha -> Archive/Alpha.
  a.fs.files.set('Archive/Alpha/one.md', a.fs.files.get('Projects/Alpha/one.md')!);
  a.fs.files.delete('Projects/Alpha/one.md');
  await a.sync();

  b.fs.files.delete('Inbox/plan.md');
  b.fs.put('Projects/plan.md', '# Q4 Plan\n## Goals\nShip v1\n## Owner\nCharlie\n');
  b.fs.put('Projects.base', 'views:\n  - type: table\n    name: Table\n    limit: 50\n');
  // Hinted sync on B creates Projects/Alpha/three.md (reusing Other/copy.md's chunk) while C deletes Other/copy.md on CAS race.
  b.fs.put('Projects/Alpha/three.md', 'duplicate payload\n');
  await c.sync();
  c.fs.files.delete('Other/copy.md');
  await c.sync();

  const r = await b.engine.sync({ changed: ['Inbox/plan.md', 'Projects/plan.md', 'Projects.base', 'Projects/Alpha/three.md'] });
  await a.sync();
  await b.sync();
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(r.conflictCopies.length, 2);
  assert.ok(r.conflictCopies.some((p) => p.startsWith('Projects/plan (conflict B ')));
  assert.ok(r.conflictCopies.some((p) => p.startsWith('Projects (conflict B ') && p.endsWith('.base')));
  assert.equal(a.fs.text('Archive/Alpha/three.md'), 'duplicate payload\n');
});
