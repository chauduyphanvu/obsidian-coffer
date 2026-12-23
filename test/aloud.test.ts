// What a screen reader is told (src/plugin/aloud.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Aloud, marksAloud, spoken, type Line } from '../src/plugin/aloud.ts';

const status = (text: string): Line => ({ text, kind: 'status' });
const note = (text: string): Line => ({ text, kind: 'note' });
const error = (text: string): Line => ({ text, kind: 'error' });

test('a count is left out of what is said, with the time left after it', () => {
  assert.equal(spoken('Receiving 340 of 8,900 · about 6 minutes left'), 'Receiving…');
  assert.equal(spoken('Sending 1 of 60'), 'Sending…');
  for (const n of ['de', 'fr', 'pl', 'de-CH', 'ar-EG', 'en-IN'].map((l) => (1_208_900).toLocaleString(l))) assert.equal(spoken(`Receiving 1 of ${n}`), 'Receiving…', n);
  for (const text of ['In sync', 'Syncing…', 'All sent · 02:30 PM', '3 files will be brought back', '2 of 3 changes still to choose']) assert.equal(spoken(text), text);
});

/** A window that shows `text` as it opens. */
function opened(text: string): Aloud {
  const a = new Aloud();
  assert.deepEqual(a.news('Sync', [status(text)], true), [], 'opening a window changes nothing');
  return a;
}

test('a status that is there as a window opens is not said until it changes, an error is', () => {
  assert.deepEqual(opened('Not synced yet').news('Sync', [status('Syncing…')], true), ['Syncing…']);
  assert.deepEqual(new Aloud().news('Sync', [status('In sync'), error('The keys were refused')], false), ['The keys were refused']);
});

test('a new step of a window says its status along with its title', () => {
  const a = opened('In sync');
  assert.deepEqual(a.news('Setting up', [status('Connecting…'), note('This takes a moment.')], true), ['Setting up', 'Connecting…']);
});

test('a sync says each state once, and not its counts', () => {
  const a = opened('In sync');
  assert.deepEqual(a.news('Sync', [status('Receiving 1 of 90')], true), ['Receiving…']);
  for (let i = 2; i <= 90; i++) assert.deepEqual(a.news('Sync', [status(`Receiving ${i} of 90 · about ${i} minutes left`)], true), []);
  assert.deepEqual(a.news('Sync', [status('In sync')], true), ['In sync']);
  assert.deepEqual(a.news('Sync', [status('In sync')], true), [], 'the window was drawn again');
});

test('a state is said again when another one stood in between', () => {
  const a = opened('In sync');
  const said = ['Syncing…', 'In sync', 'Syncing…'].map((t) => a.news('Sync', [status(t)], true));
  assert.deepEqual(said, [['Syncing…'], ['In sync'], ['Syncing…']]);
});

test('a state that only flashed by is not said, nor the one that is back after it', () => {
  const a = opened('In sync');
  assert.deepEqual(a.news('Sync', [status('Syncing…')], false), []);
  assert.deepEqual(a.news('Sync', [status('In sync')], false), []);
  assert.deepEqual(a.news('Sync', [status('In sync')], true), []);
});

test('an error is said at once, one time for as long as it stands, and again when it comes back', () => {
  const a = new Aloud();
  a.news('Save', [], true);
  assert.deepEqual(a.news('Save', [error('The disk is full')], false), ['The disk is full']);
  assert.deepEqual(a.news('Save', [error('The disk is full')], false), []);
  assert.deepEqual(a.news('Save', [error('The disk is full')], true), []);
  assert.deepEqual(a.news('Save', [], false), []);
  assert.deepEqual(a.news('Save', [error('The disk is full')], false), ['The disk is full']);
});

test('the title a window opens with is not said, as opening it reads it out; one that comes later is', () => {
  const a = new Aloud();
  assert.deepEqual(a.news('Start', [], true), []);
  assert.deepEqual(a.news('Choose a passphrase', [], false), [], 'not before it has stood');
  assert.deepEqual(a.news('Choose a passphrase', [], true), ['Choose a passphrase']);
  assert.deepEqual(a.news('Choose a passphrase', [], true), []);
});

test('what was heard some other way is not said', () => {
  const a = new Aloud();
  a.news('Start', [], true);
  a.heard('All set');
  a.heard('Enter their name.');
  assert.deepEqual(a.news('All set', [error('Enter their name.')], true), []);
});

test('a note that comes with its screen is found by reading; one that comes later is said', () => {
  const a = new Aloud();
  assert.deepEqual(a.news('Restore', [note('Changes sync first.')], true), []);
  assert.deepEqual(a.news('Restore', [note('Changes sync first.'), note('1 file brought back')], true), ['1 file brought back']);
});

test('nothing is said of an empty line', () => {
  assert.deepEqual(new Aloud().news('', [status(''), error('')], true), []);
});

test('what is on show changes with a state and not with a count', () => {
  const a = new Aloud();
  const shown = (text: string) => (a.news('Sync', [status(text)], false), a.shown);
  assert.equal(shown('Sending 1 of 60'), shown('Sending 59 of 60'));
  assert.notEqual(shown('Sending 59 of 60'), shown('In sync'));
});

test('the marked words of a line are named after it', () => {
  const pieces = [{ text: 'We eat ', changed: false }, { text: 'at home ', changed: true }, { text: 'on Friday', changed: false }, { text: ' ', changed: true }, { text: 'more', changed: true }];
  assert.equal(marksAloud(pieces), ' (changed: at home, more)');
  assert.equal(marksAloud([{ text: 'the same', changed: false }]), '');
  assert.equal(marksAloud([{ text: 'a new line', changed: true }], true), ' (all of it changed)');
});
