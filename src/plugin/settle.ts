// Settling files changed on two devices: which ones and in what order, what each side is called, what is chosen at each
// change, and what is checked before anything is written or put back. No Obsidian import, so it runs under plain Node tests.
import { changedWords, pairLines, type ChangedLines, type Choice, type Piece } from '../core/merge.ts';
import { conflictMaker, conflictOriginal, deviceInName, fileName, vaultKey } from '../core/paths.ts';
import { plural } from '../core/text.ts';
import { timeLabel } from './restore.ts';
import { unchangedSince, type Snapshot, type WholeReason } from './status.ts';

/**
 * The conflict copies to go through: those on this device's list that are still among the vault's `files`, then every
 * other file that is named like a copy and whose original is there. Someone may keep one of those on purpose, so they
 * are only offered when asked for, never reported.
 */
export function waitingCopies(listed: string[], files: string[]): string[] {
  const there = new Set(files.map(vaultKey));
  const out = new Map<string, string>();
  for (const p of listed) if (there.has(vaultKey(p))) out.set(vaultKey(p), p);
  for (const p of files.filter((f) => f.includes(' (conflict ')).sort()) {
    const original = conflictOriginal(p);
    if (original !== p && there.has(vaultKey(original)) && !out.has(vaultKey(p))) out.set(vaultKey(p), p);
  }
  return [...out.values()];
}

/** `first`, then the rest of the list from there on, and at the end what comes before it. */
export function startingAt(first: string, listed: string[]): string[] {
  const at = listed.findIndex((p) => vaultKey(p) === vaultKey(first));
  return [first, ...listed.slice(at + 1), ...listed.slice(0, Math.max(0, at))];
}

/** Files settled one after another: which one is on show, and how it went with the others. */
export class Round {
  private files: string[];
  private at = 0;
  private settled = new Set<string>();
  private left = new Set<string>();

  constructor(files: string[]) {
    this.files = files;
  }

  get file(): string {
    return this.files[this.at];
  }

  get several(): boolean {
    return this.files.length > 1;
  }

  /** "File 2 of 5"; nothing for a file on its own. */
  get place(): string {
    return this.several ? `File ${(this.at + 1).toLocaleString()} of ${this.files.length.toLocaleString()}` : '';
  }

  /** The file on show is done with (`gone`: there was nothing left to settle). False when it was the last. */
  next(how: 'settled' | 'skipped' | 'gone'): boolean {
    if (how === 'settled') this.settled.add(this.file);
    if (how === 'skipped') this.left.add(this.file);
    if (this.at === this.files.length - 1) return false;
    this.at++;
    return true;
  }

  /** A file settled before was put back, so it is waiting again. */
  undone(file: string): void {
    if (this.settled.delete(file)) this.left.add(file);
  }

  /** What to say after the last of several. */
  get summary(): string {
    const { size: done } = this.settled;
    const { size: left } = this.left;
    if (!done) return left ? `Nothing was settled: ${plural(left, 'file')} left for later.` : '';
    return `${plural(done, 'file')} settled${left ? `, ${left.toLocaleString()} left for later` : ''}.`;
  }
}

/** What a change picker calls the two texts: the first (`a`, kept by "mine") and the second (`b`, "theirs"). */
export interface PickerLabels {
  mine: string;
  theirs: string;
  /** The button that keeps the first, when its name is too long for one. */
  keepMine?: string;
  /** The buttons that choose one side at every change. */
  allMine: string;
  allTheirs: string;
  /** Under the choices, when both can be kept: in which order "Both" keeps them. */
  both: string;
  /** What the first says where it has no lines, when that is not “Not in this version”. */
  noMine?: string;
  /** Where every change starts with a choice: beside which one is on show, in how many of them lines of the second are taken. */
  taken?: (n: number, total: number) => string;
}

/** How a conflict is settled: by one file or by leaving both, or by a text made of the two. */
export type How = 'mine' | 'theirs' | 'both' | { text: string };

/** One way to settle a conflict by whole files. */
export interface WholeChoice {
  title: string;
  hint: string;
  how: 'mine' | 'theirs' | 'both';
  /** What is said once it is done. */
  done: string;
}

/** What the resolver calls the two versions, and says about them. */
export interface ConflictWords {
  labels: PickerLabels;
  /** Why the two can only be settled by whole files. */
  why: (reason: WholeReason) => string;
  choices: (reason: WholeReason) => WholeChoice[];
  /** Why nothing was saved: one of the files, or both, changed since they were compared. */
  stale: (changed: Changed) => string;
}

/**
 * The words for `copy`, made by this device (named `me`) or, as its name says, by another; `listed` when it is on this
 * device's list, which only holds copies made here. A name in letters a file name's device part cannot hold says
 * nothing about whose it is, so then the list decides.
 */
export function conflictWords(copy: string, me: string, listed: boolean, now: number): ConflictWords {
  const name = fileName(conflictOriginal(copy));
  const maker = conflictMaker(copy);
  const here = !maker || (maker.device === deviceInName(me) && (listed || /[a-z\d]/i.test(maker.device)));
  const device = maker?.device.replace(/_+/g, ' ').trim();
  const from = device || 'another device';
  const mine = here ? "this device's version" : `the version from ${from}`;
  const labels: PickerLabels = here
    ? {
        mine: 'This device',
        theirs: 'Other device',
        allMine: 'Use all from this device',
        allTheirs: 'Use all from other device',
        both: "Both keeps this device's lines first, then the other device's.",
      }
    : {
        mine: `${device || 'Another device'}, ${stampLabel(maker.time, now)}`,
        theirs: 'The file as it is now',
        keepMine: device || 'Another device',
        allMine: `Use all from ${from}`,
        allTheirs: 'Keep all as it is now',
        both: `Both keeps the lines from ${from} first, then those of the file as it is now.`,
      };
  const removed = `Removed the copy of “${name}”.`;
  return {
    labels,
    why: (reason) =>
      ({
        missing: `There is no “${name}” any more: it was deleted or renamed. Only ${mine} is left.`,
        same: 'The two versions are the same, so the copy is not needed.',
        large: 'These versions are too large to compare here. Open each to look, then choose which to keep.',
        binary: "This kind of file can't be compared line by line. Open each version to look, then choose which to keep.",
        structured: 'Mixing lines from two versions could break this kind of file. Open each version to look, then choose which to keep.',
        different: 'The two versions are too different to compare line by line. Open each to look, then choose which to keep.',
      })[reason],
    choices: (reason) => {
      if (reason === 'same') {
        return [
          { title: 'Remove the copy', hint: 'Nothing is lost: the other file is the same.', how: 'theirs', done: removed },
          { title: 'Keep both files', hint: listed ? 'Takes this off the list.' : 'Leaves both files as they are.', how: 'both', done: `Kept both versions of “${name}”.` },
        ];
      }
      const keepMine = here ? `Kept this device's version of “${name}”.` : `Kept the version from ${from} as “${name}”.`;
      if (reason === 'missing') {
        return [
          { title: `Keep ${mine}`, hint: `Puts it back as “${name}”.`, how: 'mine', done: keepMine },
          { title: 'Remove the copy', hint: `Leaves no file called “${name}”.`, how: 'theirs', done: removed },
          { title: 'Keep the copy as it is', hint: listed ? 'Takes it off this list.' : 'Leaves it where it is.', how: 'both', done: `Kept the copy of “${name}” as it is.` },
        ];
      }
      return [
        { title: `Keep ${mine}`, hint: here ? "Replaces the other device's version." : 'Replaces the file as it is now.', how: 'mine', done: keepMine },
        here
          ? { title: "Keep the other device's version", hint: "Removes this device's copy.", how: 'theirs', done: `Kept the other device's version of “${name}”.` }
          : { title: 'Keep the file as it is now', hint: `Removes the copy from ${from}.`, how: 'theirs', done: `Kept “${name}” as it is.` },
        { title: 'Keep both', hint: `Leaves both files as they are${listed ? ' and takes this off the list' : ''}.`, how: 'both', done: `Kept both versions of “${name}”.` },
      ];
    },
    stale: ({ copy: mineToo, original }) => {
      const what = mineToo && original ? 'Both versions' : original ? `“${name}”` : here ? "This device's copy" : `The copy from ${from}`;
      return `${what} changed while you were choosing, so nothing was saved. Compare again to see the latest.`;
    },
  };
}

/** "22 Dec 09:14", with the year when it is not this one. */
function stampLabel(time: number, now: number): string {
  const d = new Date(time);
  const year = d.getFullYear() !== new Date(now).getFullYear();
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(year && { year: 'numeric' }) })} ${timeLabel(time)}`;
}

/** Keys that work a picker; the numbers choose in the order the choices are shown. */
export const PICKER_KEYS = ['1', '2', '3', 'ArrowLeft', 'ArrowRight'] as const;
export type PickerKey = (typeof PICKER_KEYS)[number];

/** The changes between two texts and what is kept at each, one of them on show. Buttons, taps and keys all go through `choose`. */
export class Choices {
  at = 0;
  readonly picked: (Choice | undefined)[];
  private changes: Pick<ChangedLines, 'a' | 'b'>[];

  /** `start` is what is kept at every change to begin with; without it each waits to be chosen. */
  constructor(changes: Pick<ChangedLines, 'a' | 'b'>[], start?: Choice) {
    this.changes = changes;
    this.picked = changes.map(() => start);
  }

  /** What can be kept at the change on show: both only when each side has lines there. */
  get offered(): Choice[] {
    const { a, b } = this.changes[this.at];
    return a.length && b.length ? ['mine', 'theirs', 'both'] : ['mine', 'theirs'];
  }

  /** How many changes still have no choice. */
  get left(): number {
    return this.picked.filter((x) => !x).length;
  }

  /** At how many changes the second text's side is taken, alone or with the first's. */
  get taken(): number {
    return this.picked.filter((x) => x && x !== 'mine').length;
  }

  /** What is kept at every change; undefined while one has no choice. */
  get all(): Choice[] | undefined {
    const all = this.picked.filter((x): x is Choice => !!x);
    return all.length === this.picked.length ? all : undefined;
  }

  go(at: number): void {
    this.at = Math.max(0, Math.min(this.picked.length - 1, at));
  }

  /** A first choice at a change moves on to the next one still open. */
  choose(value: Choice): void {
    const first = !this.picked[this.at];
    this.picked[this.at] = value;
    const n = this.picked.length;
    const next = first ? this.picked.map((_, k) => (this.at + k) % n).find((i) => !this.picked[i]) : undefined;
    if (next !== undefined) this.at = next;
  }

  chooseAll(value: Choice): void {
    this.picked.fill(value);
  }

  press(key: PickerKey): void {
    if (key === 'ArrowLeft') this.go(this.at - 1);
    else if (key === 'ArrowRight') this.go(this.at + 1);
    else {
      const value = this.offered[Number(key) - 1];
      if (value) this.choose(value);
    }
  }
}

/** Whether keys typed now go into `el`, the element with the focus. */
export const isTextBox = (el: { tagName: string; isContentEditable?: boolean } | null | undefined): boolean =>
  !!el && (/^(input|textarea|select)$/i.test(el.tagName) || !!el.isContentEditable);

/** Characters of one change compared word by word, at most: it is all done before the change is drawn. */
const MAX_MARKED_CHARS = 200_000;

/** A line of a change as it is drawn, without its ending. */
export interface MarkedLine {
  pieces: Piece[];
  /** All of it is changed, in a change where other lines have only words marked: unmarked, it would read as the same on both sides. */
  whole: boolean;
}

/** Both sides of a change, the words that differ from each line's partner marked. */
export function markedLines(change: Pick<ChangedLines, 'a' | 'b'>): { mine: MarkedLine[]; theirs: MarkedLine[] } {
  const bare = (l: string) => l.replace(/\r?\n$/, '');
  const a = change.a.map(bare);
  const b = change.b.map(bare);
  const mine: (Piece[] | undefined)[] = a.map(() => undefined);
  const theirs: (Piece[] | undefined)[] = b.map(() => undefined);
  let left = MAX_MARKED_CHARS;
  pairLines(a, b).forEach((j, i) => {
    if (j < 0 || left <= 0) return;
    left -= a[i].length + b[j].length;
    const words = changedWords(a[i], b[j]);
    mine[i] = words?.removed;
    theirs[j] = words?.added;
  });
  const marks = mine.some((p) => p);
  const drawn = (pieces: (Piece[] | undefined)[], lines: string[]) =>
    lines.map((text, i): MarkedLine => ({ pieces: pieces[i] ?? [{ text, changed: false }], whole: marks && !pieces[i] && !!text.trim() }));
  return { mine: drawn(mine, a), theirs: drawn(theirs, b) };
}

/** A phone's screen, in pixels, where the window is larger than one. */
const PHONE = 800;

/**
 * How much of a side to show at first: all of it (undefined) unless it is longer than fits on a phone's screen beside the
 * title and the buttons. `marks` are how far down each marked run ends; `below` counts those the fold hides.
 */
export function foldSide(height: number, screen: number, marks: () => number[]): { height: number; below: number } | undefined {
  const phone = Math.min(screen, PHONE);
  if (height <= phone * 0.6) return undefined;
  const shown = Math.round(phone * 0.4);
  return { height: shown, below: marks().filter((end) => end > shown).length };
}

export const unfoldLabel = (below: number) => (below ? `Show all: ${plural(below, 'marked change')} further down` : 'Show all');

/** What settling needs of the vault. */
export interface SettleFiles {
  /** The file as it is on disk now, its bytes only when small enough to compare; undefined when there is none. */
  look(path: string): Promise<Snapshot | undefined>;
  read(path: string): Promise<Uint8Array>;
  /** Replaces the file, or makes it. */
  write(path: string, data: Uint8Array, mtime?: number): Promise<void>;
  /** Moves the copy to its original's name, which no file has, with the links to it. */
  putBack(copy: string, original: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** The conflict copy and the file under the original name, as they were at one time. */
export interface Pair {
  copy?: Snapshot;
  original?: Snapshot;
}

export interface Changed {
  copy: boolean;
  original: boolean;
}

/** A conflict settled, with what it takes to put both files back. */
export interface Settled {
  copy: string;
  original: string;
  /** `kept`: neither file was touched. `moved`: the copy took its original's name. `removed`: it went. `replaced`: it went and the original was written. */
  did: 'kept' | 'moved' | 'removed' | 'replaced';
  before: Pair;
  /** What settling left, which must still be so for the files to be put back. */
  after: Pair;
}

/** Undoing needs the bytes of files that are replaced or removed. More than this is not held on to, so there is no undo. */
export const MAX_UNDO_BYTES = 50 << 20;

let last: Promise<unknown> = Promise.resolve();

/** One job at a time, so that a save and an undo of one file never both pass their checks before either writes. */
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = last.then(job);
  last = run.catch(() => undefined);
  return run;
}

/** Which of the two is no longer as it was `before`; undefined when both are. */
async function changedSince(files: SettleFiles, copy: string, original: string, before: Pair): Promise<Changed | undefined> {
  const [c, o] = await Promise.all([files.look(copy), files.look(original)]);
  const changed = { copy: !unchangedSince(before.copy, c), original: !unchangedSince(before.original, o) };
  return changed.copy || changed.original ? changed : undefined;
}

/**
 * Settles a conflict if both files are still as they were `shown`; otherwise nothing is written, and `changed` says
 * which is not. There is no `undo` when the files are too large to hold on to.
 */
export function settle(files: SettleFiles, copy: string, original: string, shown: Pair, how: How): Promise<{ changed?: Changed; undo?: Settled }> {
  const did = how === 'both' ? 'kept' : how === 'theirs' ? 'removed' : how === 'mine' && !shown.original ? 'moved' : 'replaced';
  const settled = (before: Pair, after: Pair): Settled => ({ copy, original, did, before, after });
  if (did === 'kept') return Promise.resolve({ undo: settled(shown, shown) });
  return inTurn(async () => {
    const replaces = did === 'replaced';
    const undoable = did === 'moved' || (shown.copy?.size ?? 0) + (replaces ? (shown.original?.size ?? 0) : 0) <= MAX_UNDO_BYTES;
    // Read ahead of the check, so that nothing slow comes between it and the writing.
    const whole = async (path: string, s: Snapshot | undefined) => (s && !s.data ? { ...s, data: await files.read(path) } : s);
    const before = { ...shown };
    if (did !== 'moved' && (undoable || how === 'mine')) before.copy = await whole(copy, shown.copy);
    if (replaces && undoable) before.original = await whole(original, shown.original);

    const changed = await changedSince(files, copy, original, shown);
    if (changed) return { changed };
    if (did === 'moved') {
      await files.putBack(copy, original);
      return { undo: settled(before, { original: { ...shown.copy!, mtime: (await files.look(original))?.mtime ?? 0 } }) };
    }
    if (did === 'removed') {
      await files.remove(copy);
      return undoable ? { undo: settled(before, { original: shown.original }) } : {};
    }
    const data = typeof how === 'string' ? before.copy!.data! : new TextEncoder().encode(how.text);
    await files.write(original, data);
    // What was written, not what is there now: a sync may have come in already, and its change must not be undone with it.
    const after = { size: data.length, mtime: (await files.look(original))?.mtime ?? 0, data };
    await files.remove(copy);
    return undoable ? { undo: settled(before, { original: after }) } : {};
  });
}

/** What is said once `s` was undone; `name` is the original's. */
export const undoneText = ({ did }: Pick<Settled, 'did'>, name: string) =>
  did === 'kept' ? `“${name}” is back on the list.` : did === 'moved' ? `Undone: the copy of “${name}” is back as it was.` : `Undone: “${name}” and its copy are back as they were.`;

/** Puts both files back as they were before, unless either changed since `s` was settled: then nothing is written, and it returns false. */
export function undoSettled(files: SettleFiles, s: Settled): Promise<boolean> {
  if (s.did === 'kept') return Promise.resolve(true);
  return inTurn(async () => {
    if (await changedSince(files, s.copy, s.original, s.after)) return false;
    if (s.did === 'moved') {
      await files.move(s.original, s.copy);
      return true;
    }
    const { copy, original } = s.before;
    // The copy first: should the second step fail, nothing is lost.
    await files.write(s.copy, copy!.data!, copy!.mtime);
    if (s.did === 'replaced') await files.write(s.original, original!.data!, original!.mtime);
    return true;
  });
}
