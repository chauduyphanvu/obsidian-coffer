// Where the focus goes when a screen is drawn again (src/plugin/place.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextPlace, type Control, type Screen } from '../src/plugin/place.ts';

const c = (label: string, more: Partial<Control> = {}): Control => ({ kind: 'button', label, group: 'one', off: false, ...more });
const screen = (controls: Control[], title = 'Versions'): Screen => ({ title, controls });
/** What has the focus in `after`, in order of preference, when `label` had it in `before`. */
function goes(before: Screen, label: string, after: Screen, nth = 0): { to: string[]; exact: boolean; back?: string } {
  const at = before.controls.flatMap((x, i) => (x.label === label ? [i] : []))[nth];
  assert.notEqual(at, undefined, label);
  const next = nextPlace({ ...before, at }, after);
  const name = (i: number) => (after.controls[i].row === undefined ? '' : `${after.controls[i].row}: `) + after.controls[i].label;
  const same = next.same;
  const back = same === undefined ? undefined : name(same);
  return { to: [...(same !== undefined && !after.controls[same].off ? [name(same)] : []), ...next.others.map(name)], exact: next.exact, back };
}

test('a screen drawn again the same keeps the focus on the same control', () => {
  const s = screen([c('Whole text'), c('Changes'), c('Restore', { kind: 'main' })]);
  for (const x of s.controls) assert.deepEqual(goes(s, x.label, s), { to: [x.label], exact: true, back: x.label });
});

test('among controls with the same label it is the one at the same place', () => {
  const before = screen([c('Open'), c('Open'), c('Open')]);
  const next = nextPlace({ ...before, at: 1 }, screen([c('New'), c('Open'), c('Open'), c('Open')]));
  assert.equal(next.same, 2);
  assert.equal(nextPlace({ ...before, at: 2 }, screen([c('Open'), c('Open')])).same, 1, 'the last one, when there are fewer now');
});

test('a link is not taken for a button that says the same', () => {
  const before = screen([c('Open', { kind: 'link' })]);
  assert.equal(nextPlace({ ...before, at: 0 }, screen([c('Open'), c('Open', { kind: 'link' })])).same, 1);
});

test('a row that moved keeps the focus, and a row that is gone gives it to the one that took its place', () => {
  const rows = (...names: string[]) => screen(names.flatMap((row) => [c('Open', { kind: 'link', row, group: row }), c('Share it', { row, group: row })]));
  const before = rows('a.png', 'b.png', 'c.png');
  assert.deepEqual(goes(before, 'Share it', rows('new.png', 'a.png', 'b.png', 'c.png'), 1), { to: ['b.png: Share it'], exact: true, back: 'b.png: Share it' });
  assert.deepEqual(goes(before, 'Share it', rows('a.png', 'c.png'), 1), { to: ['c.png: Share it'], exact: false, back: 'c.png: Share it' });
  assert.deepEqual(goes(before, 'Share it', rows('a.png', 'b.png'), 2).to, ['b.png: Share it'], 'the last row is gone');

  const asking = (...names: string[]) => screen(names.flatMap((row) => [c('Open', { kind: 'link', row, group: row }), c('Share it', { kind: 'main', row, group: row }), c("Don't share", { row, group: row })]));
  const next = goes(asking('a.png', 'b.png', 'c.png'), 'Share it', asking('a.png', 'c.png'), 1);
  assert.deepEqual([next.to[0], next.back], ['c.png: Open', undefined], 'a second press must not share the next one too');
});

test('a key knows a control again whose label changed, and tells two with the same label apart', () => {
  const before = screen([c('This device', { key: 'mine' }), c('Other device', { key: 'theirs' })]);
  const after = screen([c('This device Not keeping', { key: 'mine' }), c('Other device Keeping', { key: 'theirs' })]);
  assert.deepEqual(goes(before, 'Other device', after).to, ['Other device Keeping']);
  const keyless = screen([c('Save'), c('Save', { key: 'save' })]);
  assert.equal(nextPlace({ ...keyless, at: 1 }, keyless).same, 1);
  assert.equal(nextPlace({ ...keyless, at: 0 }, keyless).same, 0);
});

test('a button that turns to “Saving…” is waited for, and nothing else gets the focus meanwhile', () => {
  const before = screen([c('Compare'), c('Save', { kind: 'main', key: 'save' })]);
  const busy = screen([c('Compare'), c('Saving…', { kind: 'main', key: 'save', off: true })]);
  assert.deepEqual(goes(before, 'Save', busy), { to: [], exact: true, back: 'Saving…' });
  assert.deepEqual(goes(before, 'Save', before).to, ['Save'], 'and it has the focus again afterwards');
});

test('a button that is turned off along with the rest of its screen is waited for as well', () => {
  const before = screen([c('Bucket', { kind: 'text' }), c('Check'), c('Restore', { kind: 'main' })]);
  const busy = screen(before.controls.map((x) => ({ ...x, off: true })));
  assert.deepEqual(goes(before, 'Check', busy), { to: [], exact: true, back: 'Check' });
});

test('an arrow that has come to its end passes the focus to the other one', () => {
  const before = screen([c('Previous change', { group: 'arrows' }), c('Next change', { group: 'arrows' }), c('Use all')]);
  const last = screen([c('Previous change', { group: 'arrows' }), c('Next change', { group: 'arrows', off: true }), c('Use all')]);
  assert.deepEqual(goes(before, 'Next change', last).to, ['Previous change', 'Use all'], 'what stands beside it comes first');
});

test('the focus never moves by itself to what saves, removes, leaves or opens a keyboard', () => {
  const rest = [c('Save', { kind: 'main' }), c('Remove', { kind: 'warning' }), c('Name', { kind: 'text' }), ...['Close', 'Cancel', 'Done', 'Back', 'Later', 'Skip for now'].map((l) => c(l))];
  const before = screen([c('Show more'), ...rest]);
  assert.deepEqual(goes(before, 'Show more', screen(rest)), { to: [], exact: false, back: undefined });
  assert.deepEqual(goes(screen([c('Show more'), ...rest], ''), 'Show more', screen(rest, '')).to, [], 'nor in a part of a window');
});

test('what was not there before does not get the focus', () => {
  assert.deepEqual(goes(screen([c('Check'), c('Copy')]), 'Check', screen([c('Something new'), c('Copy')])).to, ['Copy']);
});

test('a part without a title gives the focus to its first control when nothing near is left', () => {
  assert.deepEqual(goes(screen([c('Forget')], ''), 'Forget', screen([c('Look again'), c('Copy')], '')).to, ['Look again', 'Copy']);
  assert.deepEqual(goes(screen([c('Forget')]), 'Forget', screen([c('Look again')])).to, [], 'a window has its title for that');
});

test('a new step starts at its title', () => {
  const start = screen([c('This is my first device', { kind: 'main' })], 'Start');
  const where = screen([c('Cloudflare R2', { kind: 'main' }), c('Back')], 'Where');
  assert.deepEqual(goes(start, 'This is my first device', where).to, []);
  const sure = screen([c('Remove', { kind: 'warning' })], 'Remove Bo?');
  assert.deepEqual(goes(screen([c('Remove', { kind: 'warning' })], 'Members'), 'Remove', sure).to, [], 'the same word there asks something else');
});

test('a control that is on the next step too keeps the focus there', () => {
  assert.deepEqual(goes(screen([c('Back')], 'One'), 'Back', screen([c('Back')], 'Two')).to, ['Back']);
  const onward = (label: string, off = false) => c(label, { kind: 'main', key: 'onward', off });
  assert.deepEqual(goes(screen([onward('Next')], 'a.md'), 'Next', screen([onward('Next')], 'b.md')).to, ['Next']);
  assert.deepEqual(goes(screen([onward('Next')], 'a.md'), 'Next', screen([onward('Next', true)], 'b.md')).to, [], 'unless it can not be pressed');
});

test('a text box that is gone or turned off does not send the focus to another text box', () => {
  const before = screen([c('Name', { kind: 'text' }), c('Folder', { kind: 'text' }), c('Suggest')]);
  assert.deepEqual(goes(before, 'Name', before).to, ['Name']);
  assert.deepEqual(goes(before, 'Name', screen([c('Folder', { kind: 'text' }), c('Suggest')])).to, ['Suggest']);
});

test('a list of thousands takes no time', () => {
  const rows = (from: number) => screen(Array.from({ length: 11_000 }, (_, i) => c('Open', { kind: 'link', row: `n${i + from}`, group: i })));
  const start = performance.now();
  const next = nextPlace({ ...rows(0), at: 7000 }, screen([...rows(0).controls.slice(0, 7000), ...rows(0).controls.slice(7001)]));
  assert.deepEqual([next.same, next.exact], [7000, false]);
  assert.equal(nextPlace({ ...rows(0), at: 7000 }, screen([])).others.length, 0);
  assert.ok(performance.now() - start < 1000);
});
