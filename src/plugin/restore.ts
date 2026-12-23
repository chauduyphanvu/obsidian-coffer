// What a restore does, and how the past reads to a person. No Obsidian import, so it runs under plain Node tests.
import { breather } from '../core/breathe.ts';
import { pool } from '../core/bytes.ts';
import { compileExcludes, type SyncConfig } from '../core/config.ts';
import { deleteLimit, type GcCounts, type RepairReport, type SyncEngine } from '../core/engine.ts';
import { diffCounts, lineDiff, mergeFor, pairLines, type DiffRegion } from '../core/merge.ts';
import { ext, fileName, vaultKey } from '../core/paths.ts';
import { DAY } from '../core/retention.ts';
import { isInside } from '../core/scopedfs.ts';
import { errorText, plural } from '../core/text.ts';
import { operationMoves, type CommitSummary, type Operation, type RestorePlan, type UndoPlan, type UndoSkip } from '../core/timeline.ts';
import type { Entry, FileStat } from '../core/types.ts';
import type { VerifyReport } from '../core/verify.ts';
import type { PickerLabels } from './settle.ts';
import { MAX_COMPARE_BYTES, asText, describeFailure, sameBytes } from './status.ts';

/** `add` brings back a file that is not there now, `change` replaces one that is, `remove` takes one away. */
export interface Step {
  kind: 'add' | 'change' | 'remove';
  path: string;
  entry?: Entry;
  /** What to write when no stored version holds it: an undo's merge of a file changed since. */
  data?: Uint8Array;
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * A restore plan as steps, removals first (see `planRestore`), each kind in path order, without the paths
 * `keptOut` protects. `current` is the file table the plan was made against. `left` counts the paths left out.
 */
export function restoreSteps(plan: RestorePlan, current: Map<string, unknown>, keptOut: (path: string) => boolean): { steps: Step[]; left: number } {
  const remove: Step[] = plan.remove.filter((path) => !keptOut(path)).map((path) => ({ kind: 'remove' as const, path })).sort(byPath);
  const write: Step[] = plan.write
    .filter((w) => !keptOut(w.path))
    .map((w) => ({ kind: current.has(w.path) ? ('change' as const) : ('add' as const), path: w.path, entry: w.entry }))
    .sort(byPath);
  return { steps: [...remove, ...write], left: plan.remove.length + plan.write.length - remove.length - write.length };
}

/**
 * `kept`, and the files `engine` leaves in storage until asked for, as they are now. Those are not on this device, so
 * a restore would count them among the files to remove or change. Asked of the engine and not of the last sync, which
 * may not have run yet since the app started.
 */
export async function keepDeferred(kept: (path: string) => boolean, engine: Pick<SyncEngine, 'deferred'>): Promise<(path: string) => boolean> {
  const left = new Set((await engine.deferred()).map((f) => f.path));
  return (path) => kept(path) || left.has(path);
}

/** What a restore says of the paths it left as they are: excluded here, or left in storage. */
export const leftNote = (left: number) => `${plural(left, 'file')} left out of sync or in storage on this device ${left === 1 ? 'stays as it is' : 'stay as they are'}.`;

/** What becomes of `n` files a restore wrote: the next sync sends them, unless the place only receives, which never sends. */
export function sentNote(n: number, receivesOnly: boolean): string {
  if (!receivesOnly) return `The next sync sends ${n === 1 ? 'it' : 'them'} to your other devices.`;
  return `The restored ${n === 1 ? 'file stays' : 'files stay'} on this device and ${n === 1 ? 'is' : 'are'} not sent, because this device only receives changes.`;
}

/** What the picker says when lines of an earlier version are brought back into the note as it is now. */
export const BRING_BACK: PickerLabels = {
  mine: 'As it is now',
  theirs: 'From this version',
  allMine: 'Leave all as it is now',
  allTheirs: 'Bring back all',
  both: 'Both keeps the lines as they are now first, then the ones from this version.',
  noMine: 'Not in the note now',
  taken: (n, total) => `${n.toLocaleString()} of ${total.toLocaleString()} to bring back`,
};

export const bringBackLabel = (n: number) => (n ? `Bring back ${plural(n, 'place')}` : 'Bring back');

export const BRING_BACK_STALE = 'The note changed while you were choosing, so nothing was brought back.';

/** What is said once `n` places of the note at `path` were brought back from the version made at `time`. */
export const broughtBack = (n: number, path: string, time: number, now: number) =>
  `Brought back ${plural(n, 'place')} in “${noteName(path)}” from the version of ${momentLabel(time, now).replace(/^on /, '')}.`;

/** A failed read of the history, for the screens that only read it. A pack that is gone costs the versions in it, and stops nothing else. */
export function historyFailure(e: unknown): string {
  if (/^Remote pack \S+ is missing/.test(errorText(e))) {
    return `The data of this version is no longer in storage, so it cannot be restored. The files on this device are untouched. “Check synced data for damage” shows what else is affected. (${errorText(e)})`;
  }
  const p = describeFailure(e);
  return p.id.startsWith('failed') ? p.detail : `${p.title}. ${p.detail}`;
}

export function countSteps(steps: Step[]): Record<Step['kind'], number> {
  const out = { add: 0, change: 0, remove: 0 };
  for (const s of steps) out[s.kind]++;
  return out;
}

/** Two plans touch the same paths in the same ways. */
export const sameSteps = (a: Step[], b: Step[]) => a.length === b.length && a.every((s, i) => s.kind === b[i].kind && s.path === b[i].path);

/** "3 files will be brought back, 2 changed and 1 removed." With `done`, the same in the past. */
export function stepSummary(c: Record<Step['kind'], number>, done = false): string {
  const parts: [number, string][] = [[c.add, 'brought back'], [c.change, 'changed'], [c.remove, 'removed']];
  const said = parts.filter(([n]) => n > 0).map(([n, verb], i) => (i ? `${n.toLocaleString()} ${verb}` : `${plural(n, 'file')} ${done ? (n === 1 ? 'was' : 'were') : 'will be'} ${verb}`));
  if (!said.length) return done ? 'Nothing was changed.' : 'Nothing needs to change: it already matches that time.';
  return `${said.length > 1 ? `${said.slice(0, -1).join(', ')} and ${said.at(-1)}` : said[0]}.`;
}

/** A note by its name alone, another file with its extension. */
export const noteName = (path: string) => (ext(path) === 'md' ? fileName(path).slice(0, -3) : fileName(path));

export const scopeName = (folder: string) => (folder ? `“${folder.replace(/\/+$/, '')}”` : 'the whole vault');

/** Paths a restore never touches: those excluded from sync on this device, and anything inside `folders`. */
export function keepOut(exclude: string[], folders: string[]): (path: string) => boolean {
  const excluded = compileExcludes(exclude);
  const inside = folders.map((f) => `${f.replace(/\/+$/, '')}/`);
  return (path) => excluded(path) || inside.some((f) => path.startsWith(f));
}

/**
 * Where each of `paths` comes back: where it was when that is free, otherwise beside it as “name (restored).md”,
 * then “(restored 2)” and on. `taken` holds the vault's paths in lower case, as some file systems ignore case;
 * the chosen paths are added to it, so files restored together do not land on each other.
 */
export function placeRestored(paths: string[], taken: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const path of paths) {
    const slash = path.lastIndexOf('/');
    const dot = path.lastIndexOf('.');
    const at = dot > slash + 1 ? dot : path.length;
    let to = path;
    for (let n = 1; taken.has(vaultKey(to).toLowerCase()); n++) to = `${path.slice(0, at)} (restored${n > 1 ? ` ${n}` : ''})${path.slice(at)}`;
    taken.add(vaultKey(to).toLowerCase());
    out.set(path, to);
  }
  return out;
}

/**
 * Where the links of a past note lead, among the files of that time. As Obsidian resolves them: a path from the
 * vault's root or from the note's folder, with or without `.md`, or failing that a file of that name anywhere, the
 * one beside the note first and then the one nearest the root. Letter case is ignored. The paths are gone through only
 * once a note is shown, as at most times looked at none is.
 */
export class PastLinks {
  /** Those not gone through yet. */
  private paths: Iterable<string>;
  private byPath = new Map<string, string>();
  private byName = new Map<string, string[]>();

  constructor(paths: Iterable<string>) {
    this.paths = (function* () {
      yield* paths;
    })();
  }

  /** Goes through the paths with breaks for the app. Without it the first `resolve` does so in one go, a frame or two in a large vault. */
  async ready(): Promise<void> {
    const breathe = breather();
    for (const path of this.paths) {
      this.add(path);
      await breathe();
    }
  }

  private add(path: string): void {
    const low = vaultKey(path).toLowerCase();
    this.byPath.set(low, path);
    const name = low.slice(low.lastIndexOf('/') + 1);
    for (const n of name.endsWith('.md') ? [name, name.slice(0, -3)] : [name]) {
      const same = this.byName.get(n);
      if (same) same.push(path);
      else this.byName.set(n, [path]);
    }
  }

  /** `link` as a link's target is written, with any `#heading` or `|alias`; `from` is the note it is in. */
  resolve(link: string, from: string): string | undefined {
    for (const path of this.paths) this.add(path);
    const target = vaultKey(link.split('|')[0].split('#')[0].trim()).replace(/^\/+/, '').toLowerCase();
    if (!target) return this.byPath.get(vaultKey(from).toLowerCase());
    const dir = from.includes('/') ? `${vaultKey(from).slice(0, from.lastIndexOf('/')).toLowerCase()}/` : '';
    for (const p of [target, `${target}.md`, `${dir}${target}`, `${dir}${target}.md`]) {
      const hit = this.byPath.get(p);
      if (hit) return hit;
    }
    const named = this.byName.get(target.slice(target.lastIndexOf('/') + 1)) ?? [];
    const fits = target.includes('/') ? named.filter((p) => [`/${target}`, `/${target}.md`].some((end) => `/${p.toLowerCase()}`.endsWith(end))) : named;
    const depth = (p: string) => p.split('/').length;
    return fits.find((p) => p.toLowerCase().startsWith(dir) && depth(p) === depth(`${dir}x`)) ?? [...fits].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))[0];
  }
}

/** `localeCompare` with these options sets them up anew for every pair, which takes most of the time of sorting a vault. */
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export interface FolderTree {
  get(dir: string): { folders: string[]; files: string[] } | undefined;
}

/** The folders and files directly inside each folder of `paths` ('' for the root), each list sorted by name once it is asked for. */
export function folderTree(paths: Iterable<string>): FolderTree {
  const tree = new Map<string, { folders: string[]; files: string[] }>();
  const above = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const at = (dir: string) => {
    let d = tree.get(dir);
    if (d) return d;
    tree.set(dir, (d = { folders: [], files: [] }));
    if (dir) at(above(dir)).folders.push(dir);
    return d;
  };
  at('');
  for (const path of paths) at(above(path)).files.push(path);
  const sorted = new Map<string, { folders: string[]; files: string[] }>();
  return {
    get: (dir) => {
      const d = tree.get(dir);
      if (d && !sorted.has(dir)) sorted.set(dir, { folders: d.folders.sort(names.compare), files: d.files.sort(names.compare) });
      return sorted.get(dir);
    },
  };
}

export interface Failed {
  path: string;
  message: string;
}

/** Why an undo leaves a file as it is: `planUndo`'s reasons, and `lost` for a version whose data storage no longer holds. */
export type Skipped = { path: string; why: UndoSkip | 'lost' };

const SKIPPED: Record<Skipped['why'], string> = {
  edited: 'changed since in a way that cannot be combined with the undo',
  'added-edited': 'added by that change and edited since, so it stays',
  'made-again': 'deleted by that change and made again since',
  gone: 'deleted or moved since',
  taken: 'something else has its old name now',
  lost: 'the version from before is no longer in storage',
};

export const skippedNote = (s: Skipped) => `${s.path}: ${SKIPPED[s.why]}`;

/** "312 files moved, 2 changed": what an operation did, a file it moved unchanged counted once. */
export function operationLabel(op: Pick<Operation, 'changes'>): string {
  const moves = operationMoves(op.changes);
  const moved = new Set(moves.flatMap((m) => [m.from, m.to]));
  const rest = op.changes.filter((ch) => !moved.has(ch));
  const count = (n: number, verb: string) => (n ? [`${n.toLocaleString()} ${verb}`] : []);
  const parts = [
    ...count(moves.length, 'moved'),
    ...count(rest.filter((ch) => !ch.before).length, 'added'),
    ...count(rest.filter((ch) => ch.before && ch.after).length, 'changed'),
    ...count(rest.filter((ch) => !ch.after).length, 'deleted'),
  ];
  return parts.length ? parts.join(', ') : 'no files changed';
}

/**
 * An undo plan as steps, removals first, without the paths `keptOut` protects. A file changed since is read in its
 * three versions and merged, as the sync merges that kind of file (`mergeable` says which kinds); where the result is
 * what the file holds now there is nothing to do, and where the versions cannot be read or combined the file is left
 * as it is and listed. `current` is the file table the plan was made against.
 */
export async function undoSteps(
  plan: UndoPlan,
  current: Map<string, unknown>,
  keptOut: (path: string) => boolean,
  read: (entry: Entry) => Promise<Uint8Array>,
  mergeable: (path: string) => boolean,
  parallel = 4,
): Promise<{ steps: Step[]; skipped: Skipped[]; left: number }> {
  const out = (path: string) => !keptOut(path);
  const skipped: Skipped[] = plan.skipped.filter((s) => out(s.path));
  const remove: Step[] = plan.remove.filter(out).map((path) => ({ kind: 'remove' as const, path }));
  const write: Step[] = plan.write.filter((w) => out(w.path)).map((w) => ({ kind: current.has(w.path) ? ('change' as const) : ('add' as const), path: w.path, entry: w.entry }));
  const merges = plan.merge.filter((m) => out(m.path));
  const text = (data: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(data);
  await pool(merges, parallel, async (m) => {
    if (!mergeable(m.path)) return void skipped.push({ path: m.path, why: 'edited' });
    let versions: Uint8Array[];
    try {
      versions = await Promise.all([read(m.base), read(m.ours), read(m.theirs)]);
    } catch {
      return void skipped.push({ path: m.path, why: 'lost' });
    }
    let merged: string | null;
    try {
      merged = mergeFor(m.path)(text(versions[0]), text(versions[1]), text(versions[2]));
      if (merged === text(versions[1])) return;
    } catch {
      merged = null;
    }
    if (merged === null) skipped.push({ path: m.path, why: 'edited' });
    else write.push({ kind: 'change', path: m.path, data: new TextEncoder().encode(merged) });
  });
  const left = plan.remove.length + plan.write.length + plan.merge.length + plan.skipped.length - remove.length - write.length - skipped.length;
  return { steps: [...remove.sort(byPath), ...write.sort(byPath)], skipped: skipped.sort(byPath), left };
}

/** Where a restore is applied, by the paths of its steps. */
export interface RestoreTarget {
  stat(path: string): Promise<FileStat | null>;
  write(path: string, data: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** The content of a version, from storage. */
  read(entry: Entry): Promise<Uint8Array>;
}

/** What this device last synced of a file: its size and time on disk then. */
export type SyncedStat = { lsize: number; lmtime: number };

const UNSENT = 'Changed on this device and not synced yet, so it was left as it is. Sync, then restore again to replace it.';

/** A file as it is now (`now`) holds changes the sync has not sent: it is not the one last synced, or none was. */
export const unsent = (now: FileStat | null, synced: SyncedStat | undefined) => !!now && (!synced || synced.lsize !== now.size || synced.lmtime !== now.mtime);

/**
 * Applies `steps`: removals one by one, then writes, `parallel` at a time. One file failing does not stop the rest.
 * A file is changed or removed only when it is the one this device last synced (`synced`, by path), so that what it
 * holds now is in storage too: one with changes a sync has not sent, as one the sync before could not finish, one
 * edited while the restore runs, or a new file in the way, is left as it is and listed as failed. That is checked
 * right before each change, after the version to write has been downloaded.
 */
export async function applyRestore(
  steps: Step[],
  synced: Map<string, SyncedStat>,
  t: RestoreTarget,
  parallel: number,
  progress: (kind: 'remove' | 'write', done: number, total: number) => void = () => {},
): Promise<{ done: Step[]; failed: Failed[] }> {
  const done: Step[] = [];
  const failed: Failed[] = [];
  const settled = async (path: string) => {
    if (unsent(await t.stat(path), synced.get(path))) throw new Error(UNSENT);
  };
  const run = async (s: Step) => {
    try {
      if (s.kind === 'remove') {
        await settled(s.path);
        await t.remove(s.path);
      } else {
        const data = s.data ?? (await t.read(s.entry!));
        await settled(s.path);
        await t.write(s.path, data);
      }
      done.push(s);
    } catch (e) {
      failed.push({ path: s.path, message: errorText(e) });
    }
  };
  const removals = steps.filter((s) => s.kind === 'remove');
  const writes = steps.filter((s) => s.kind !== 'remove');
  for (const [i, s] of removals.entries()) {
    progress('remove', i + 1, removals.length);
    await run(s);
  }
  let n = 0;
  await pool(writes, parallel, async (s) => {
    await run(s);
    progress('write', ++n, writes.length);
  });
  return { done, failed };
}

/**
 * Whether a restore that wrote `write` files and removed `remove`, out of `synced`, shrinks the files by more than the
 * guard against mass deletion allows (`deleteLimit`). The sync that sends it marks the removals as confirmed, so it
 * passes, and so do devices on this version receiving it; a device on an older version pauses. Returns the limit
 * when it is crossed.
 */
export function deleteLimitCrossed(write: number, remove: number, synced: number, cfg: Pick<SyncConfig, 'maxDeleteCount' | 'maxDeleteFraction'>): number | undefined {
  const limit = deleteLimit(synced, cfg);
  return remove - write > limit ? Math.floor(limit) : undefined;
}

const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** "Today", "Yesterday", "Monday 9 November", with the year when it is not this one. */
export function dayLabel(time: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(time)) / DAY);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const d = new Date(time);
  const year = d.getFullYear() !== new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', ...(year && { year: 'numeric' }) });
}

const CLOCK = { hour: '2-digit', minute: '2-digit' } as const;

export const timeLabel = (time: number, seconds = false) => new Date(time).toLocaleTimeString([], { ...CLOCK, ...(seconds && { second: '2-digit' }) });

/** Times of day for a list, each as `timeLabel` gives it, with seconds only where two of them fall in the same minute. */
export function timeLabels(times: number[]): string[] {
  const minute = (t: number) => Math.floor(t / 60_000);
  const seen = new Map<number, number>();
  for (const t of times) seen.set(minute(t), (seen.get(minute(t)) ?? 0) + 1);
  // Made once for the list, as making one takes longer than using it. Not kept: the device may move to another time zone.
  const plain = new Intl.DateTimeFormat([], CLOCK);
  const exact = new Intl.DateTimeFormat([], { ...CLOCK, second: '2-digit' });
  return times.map((t) => {
    const seconds = seen.get(minute(t))! > 1;
    // A formatter refuses a time that is no date, which `timeLabel` names.
    return Number.isNaN(new Date(t).getTime()) ? timeLabel(t, seconds) : (seconds ? exact : plain).format(t);
  });
}

/** A moment inside a sentence: "today at 14:32", "on Monday 9 November at 14:32". */
export function momentLabel(time: number, now: number): string {
  const day = dayLabel(time, now);
  return `${day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : `on ${day}`} at ${timeLabel(time)}`;
}

/**
 * Items in their order, under a heading each time the day differs from the item before. Lists of the past keep the
 * order things were synced in, and devices whose clocks disagree can stamp them out of order, so a day can come again.
 */
export function byDay<T>(items: T[], timeOf: (item: T) => number, now: number): { day: string; items: T[] }[] {
  const out: { day: string; items: T[] }[] = [];
  let start: number | undefined;
  for (const item of items) {
    // Naming a day is slow, and most items are of the same one as the item before.
    const starts = startOfDay(timeOf(item));
    if (starts === start) {
      out.at(-1)!.items.push(item);
      continue;
    }
    start = starts;
    const day = dayLabel(timeOf(item), now);
    if (out.at(-1)?.day === day) out.at(-1)!.items.push(item);
    else out.push({ day, items: [item] });
  }
  return out;
}

/** Whether a day heads more than one group, which the list should explain. */
export const repeatsDay = (groups: { day: string }[]) => new Set(groups.map((g) => g.day)).size < groups.length;

/**
 * The times one place can be restored to, a page at a time, newest first, read from a history that `open` gives once.
 * `reset` starts over for another place and drops what is still loading for the one before, so a slow answer can
 * not fill the list, or the history later pages come from, with another place's times.
 */
export class MomentPages<L> {
  look?: L;
  moments: CommitSummary[] = [];
  more = true;
  loading = false;
  private generation = 0;
  private open: () => Promise<L>;
  private page: (look: L, beforeSeq: number | undefined) => Promise<CommitSummary[]>;
  private size: number;

  /** `page` gives up to `size` moments, the newest first, before the commit `beforeSeq` (from the newest when undefined). */
  constructor(open: () => Promise<L>, page: (look: L, beforeSeq: number | undefined) => Promise<CommitSummary[]>, size: number) {
    this.open = open;
    this.page = page;
    this.size = size;
  }

  reset(): void {
    this.generation++;
    this.look = undefined;
    this.moments = [];
    this.more = true;
    this.loading = false;
  }

  /** Loads the next page. False when nothing was added: one was loading already, or `reset` came meanwhile. */
  async next(): Promise<boolean> {
    if (this.loading) return false;
    const generation = this.generation;
    const current = () => generation === this.generation;
    this.loading = true;
    try {
      const look = this.look ?? (await this.open());
      if (!current()) return false;
      this.look = look;
      const page = await this.page(look, this.moments.at(-1)?.seq);
      if (!current()) return false;
      this.moments.push(...page);
      this.more = page.length === this.size;
      return true;
    } catch (e) {
      if (!current()) return false;
      throw e;
    } finally {
      if (current()) this.loading = false;
    }
  }
}

export const deviceLabel = (device: string, me: string) => (device === me ? 'this device' : device);

/** What one sync did across the vault: "3 added, 2 changed, 1 deleted", leaving out what it did not do. */
export function changesLabel(c: { added: number; changed: number; deleted: number }): string {
  const parts = [c.added && `${c.added.toLocaleString()} added`, c.changed && `${c.changed.toLocaleString()} changed`, c.deleted && `${c.deleted.toLocaleString()} deleted`].filter(Boolean);
  return parts.length ? parts.join(', ') : 'no files changed';
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1000) return plural(bytes, 'byte');
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes / 1000;
  let i = 0;
  for (; n >= 999.5 && i < units.length - 1; i++) n /= 1000;
  return `${n < 9.95 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/** Every word typed appears somewhere in the path, its name or its folders, in any case. */
export function matchesQuery(query: string): (path: string) => boolean {
  const words = vaultKey(query).toLowerCase().split(/\s+/);
  return (path) => {
    const p = vaultKey(path).toLowerCase();
    return words.every((w) => p.includes(w));
  };
}

/** What the filter shows when it was filled in with a folder: until something else is typed, exactly what is in that folder. */
export const folderQuery = (folder: string) => (folder ? `${folder}/` : '');
export const matchesFolderQuery = (query: string, folder: string) =>
  folder && query === folderQuery(folder) ? (path: string) => isInside(folder, path) : matchesQuery(query);

const TEXT = new Set(['md', 'markdown', 'txt', 'canvas', 'base', 'json', 'css', 'js', 'ts', 'csv', 'tsv', 'html', 'htm', 'xml', 'svg', 'yaml', 'yml', 'tex', 'org', 'rst', 'toml', 'ini', 'log']);

/** Versions worth downloading to count their changed lines: text by name, and small enough to compare. */
export const countable = (path: string, size: number) => TEXT.has(ext(path)) && size <= MAX_COMPARE_BYTES;

/** Lines added and removed from `older` to `newer`; undefined when either is not text or they differ too much to follow. */
export function lineChanges(older: Uint8Array, newer: Uint8Array): { added: number; removed: number } | undefined {
  const a = asText(older);
  const b = asText(newer);
  const regions = a === undefined || b === undefined ? null : lineDiff(a, b);
  if (!regions) return undefined;
  const { added, removed } = diffCounts(regions);
  return { added, removed };
}

/** `partner` is the place in the list of the line a changed one is compared with word by word, when it has one. */
export type DiffLine = { kind: 'same' | 'added' | 'removed'; text: string; partner?: number } | { kind: 'gap'; lines: number };

/**
 * The lines to show for `regions`: every changed line, removed before added, with up to `context` shared lines
 * either side of each change. A longer shared run becomes a gap saying how many lines it hides.
 */
export function diffLines(regions: DiffRegion[], context: number): DiffLine[] {
  const out: DiffLine[] = [];
  const line = (kind: 'same' | 'added' | 'removed', l: string, partner?: number) =>
    out.push({ kind, text: l.replace(/\r?\n$/, ''), ...(partner !== undefined && { partner }) });
  const same = (l: string) => line('same', l);
  regions.forEach((r, i) => {
    if (r.kind === 'change') {
      const removedAt = out.length;
      const addedAt = removedAt + r.a.length;
      const partners = new Map<number, number>();
      pairLines(r.a, r.b).forEach((j, k) => {
        if (j >= 0) partners.set(removedAt + k, addedAt + j).set(addedAt + j, removedAt + k);
      });
      for (const l of r.a) line('removed', l, partners.get(out.length));
      for (const l of r.b) line('added', l, partners.get(out.length));
      return;
    }
    const n = r.lines.length;
    const head = i > 0 ? context : 0;
    const tail = i < regions.length - 1 ? context : 0;
    if (head + tail >= n) {
      r.lines.forEach(same);
      return;
    }
    r.lines.slice(0, head).forEach(same);
    out.push({ kind: 'gap', lines: n - head - tail });
    r.lines.slice(n - tail).forEach(same);
  });
  return out;
}

export type Preview =
  | { kind: 'changes'; text: string; lines: DiffLine[]; added: number; removed: number }
  | { kind: 'same'; text: string }
  | { kind: 'text'; text: string; why: 'missing' | 'different' }
  | { kind: 'facts'; why: 'binary' | 'large' };

/**
 * How to show a version (undefined: too large to read) beside the current file (null: there is none; undefined:
 * too large to read): the changes restoring it would make, or failing that its whole text, or only the facts.
 */
export function previewVersion(version: Uint8Array | undefined, current: Uint8Array | null | undefined): Preview {
  if (!version) return { kind: 'facts', why: 'large' };
  const text = asText(version);
  if (text === undefined) return { kind: 'facts', why: 'binary' };
  if (current === null) return { kind: 'text', text, why: 'missing' };
  if (current && sameBytes(current, version)) return { kind: 'same', text };
  const now = current && asText(current);
  const regions = now === undefined ? null : lineDiff(now, text);
  if (!regions) return { kind: 'text', text, why: 'different' };
  const { added, removed } = diffCounts(regions);
  return { kind: 'changes', text, lines: diffLines(regions, 3), added, removed };
}

export interface VerifyFinding {
  title: string;
  detail: string;
  /** Files whose current version is affected; for earlier versions lost, the files they belong to. */
  files: string[];
  /** `warning` when the current files are fine and only earlier versions are lost. */
  tone: 'critical' | 'warning';
  /** The checker's own words, for anyone who wants them. */
  messages: string[];
}

/** Chosen by a problem's `earlier`, so its pattern matches nothing. */
const EARLIER: [RegExp, string, string] = [
  /(?!)/,
  'Earlier versions can no longer be restored',
  'The current version of these files is fine, but an earlier version that history offers was stored in data that is gone, and no file has it now.',
];

const FINDINGS: [RegExp, string, string][] = [
  [/^pack\//, 'Stored file data is missing or damaged', 'Some of the encrypted data the files below are stored in could not be found or read. Other devices may be unable to download them.'],
  [/^log\//, 'Part of the sync history is missing or damaged', 'Devices may stop syncing until it is repaired, and some earlier times may not be restorable.'],
  [/^snap\//, 'A stored overview of the vault is damaged', 'New devices start from it, so setting one up may fail.'],
  [/(?:)/, 'Something in storage does not add up', 'The details below say what.'],
  EARLIER,
];

/** Whether storing data again from this device's files could help: it cannot bring back what only earlier versions need. */
export const canRepair = (r: VerifyReport) => r.problems.some((p) => (p.data || p.object?.startsWith('pack/')) && !p.earlier);

/** A check's report in plain words: what was checked, and each kind of problem once, with the files it affects. */
export function describeVerify(r: VerifyReport): { ok: boolean; title: string; detail: string; findings: VerifyFinding[] } {
  const checked =
    `Checked ${plural(r.files, 'file')}, the history of ${plural(r.commits, 'sync')} and ${plural(r.packs, 'storage object')}` +
    (r.deep ? `, and downloaded ${sizeLabel(r.bytes)} to check what is inside.` : '.');
  if (!r.problems.length) return { ok: true, title: 'No damage found', detail: checked, findings: [] };
  const found = new Map<number, VerifyFinding>();
  for (const p of r.problems) {
    const i = p.earlier ? FINDINGS.length - 1 : p.data ? 0 : FINDINGS.findIndex(([re]) => re.test(p.object ?? ''));
    let f = found.get(i);
    if (!f) found.set(i, (f = { title: FINDINGS[i][1], detail: FINDINGS[i][2], files: [], tone: p.earlier ? 'warning' : 'critical', messages: [] }));
    f.files.push(...(p.paths ?? p.earlier ?? []));
    f.messages.push(p.message);
  }
  const findings = [...found.entries()].sort(([a], [b]) => a - b).map(([, f]) => ({ ...f, files: [...new Set(f.files)].sort() }));
  return {
    ok: false,
    title: `${plural(r.problems.length, 'problem')} found`,
    detail: `${checked} Nothing was changed. Keep the files on your devices: they may be the only good copies.`,
    findings,
  };
}

export interface RepairGroup {
  title: string;
  detail: string;
  files: string[];
  /** `ok` for what was fixed, `warning` for what history lost, `critical` for what is still missing. */
  tone: 'ok' | 'warning' | 'critical';
}

/**
 * A repair's report in plain words: what was stored again, what could not be, and what history lost. A repair that
 * found nothing says how far it looked: without `deep` it saw that every object is there and long enough, not what is inside.
 */
export function describeRepair(r: RepairReport, deep = false): { ok: boolean; title: string; detail: string; groups: RepairGroup[] } {
  const looked = deep
    ? 'is there and has its full size, and what your files use was read and is intact'
    : 'is there and has its full size. A quick look cannot read what is inside them: the thorough check does';
  const groups: RepairGroup[] = [];
  if (r.repaired.length) {
    groups.push({
      title: 'Stored again from this device',
      detail: 'These files were missing or damaged in storage. Their data was stored again from the copies on this device, so other devices can download them.',
      files: r.repaired,
      tone: 'ok',
    });
  }
  if (r.unrepaired.length) {
    groups.push({
      title: 'Still missing: run this on a device that has them',
      detail: 'This device does not have all the data these files are stored in. Run the repair on a device that has them, and keep their files on your devices meanwhile: they may be the only good copies.',
      files: r.unrepaired,
      tone: 'critical',
    });
  }
  if (r.historyOnly.length) {
    groups.push({
      title: 'Earlier versions that can no longer be restored',
      detail: 'The current version of these files is fine, but an earlier version that history offers was stored in data that is gone, and no file has it now.',
      files: r.historyOnly,
      tone: 'warning',
    });
  }
  if (!groups.length) return { ok: true, title: 'Nothing to repair', detail: `Every stored object that your files and their history need ${looked}.`, groups };
  const stored = r.chunks ? `Stored ${plural(r.chunks, 'piece')} of data again.` : 'Storage still held the same data for other files, so nothing had to be uploaded.';
  if (r.unrepaired.length) {
    const done = r.repaired.length ? `Repaired ${plural(r.repaired.length, 'file')}. ${stored}` : 'Nothing could be stored again.';
    return { ok: false, title: `${plural(r.unrepaired.length, 'file')} could not be repaired`, detail: done, groups };
  }
  if (r.repaired.length) return { ok: true, title: `Repaired ${plural(r.repaired.length, 'file')}`, detail: stored, groups };
  return { ok: true, title: 'Nothing to repair', detail: `Every stored object that your files need ${looked}.`, groups };
}

/** What a clean-up of storage did, in plain words, including when there was nothing to do. */
export function describeCleanup(r: GcCounts): string {
  const said: string[] = [];
  if (r.packsDeleted || r.snapshotsDeleted) {
    const objects = r.packsDeleted ? `${plural(r.packsDeleted, 'storage object')} (${sizeLabel(r.bytesFreed)})` : '';
    const overviews = r.snapshotsDeleted ? `${plural(r.snapshotsDeleted, 'old overview')} of the vault` : '';
    said.push(`Deleted ${[objects, overviews].filter(Boolean).join(' and ')} that no version you can restore needs.`);
  }
  if (r.packsCombined) {
    said.push(
      `Copied the data still in use out of ${plural(r.packsCombined, 'small or mostly unused storage object')} into ${plural(r.packsWritten, 'new one')} (${sizeLabel(r.bytesMoved)}). ` +
        `The old ones (${sizeLabel(r.bytesFreedLater)}) are deleted by a later clean-up, once no version you can restore reads them.`,
    );
  }
  return said.length ? said.join(' ') : 'Nothing needed cleaning up: no stored version has expired, and the stored data is already packed tightly.';
}

export const verifyProgress = (p: { phase: 'log' | 'chunks'; done: number; total: number }) =>
  `${p.phase === 'log' ? 'Reading the sync history' : 'Downloading and checking stored data'}: ${p.done.toLocaleString()} of ${p.total.toLocaleString()}`;
