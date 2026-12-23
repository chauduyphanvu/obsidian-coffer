// Who changed what in a shared folder, in words: the Activity screen, and the notice after a sync that brought in other
// people's changes. No Obsidian import, so it runs under plain Node tests.
import { agoText } from '../core/devices.ts';
import type { Arrival } from '../core/engine.ts';
import { MemberBook, type Member, type MemberChange } from '../core/members.ts';
import { isInside } from '../core/scopedfs.ts';
import { plural } from '../core/text.ts';
import { sentTogether, type Activity } from '../core/timeline.ts';
import { changesLabel, noteName, timeLabel } from './restore.ts';
import { kindNoun } from './suggestions.ts';

/** What tells this device's own changes from others': its member id in a shared folder with members, and its name. */
export interface Self {
  member?: string;
  device: string;
  /** Every member change the device holds, oldest first, for names; none for a folder shared with a passphrase. */
  changes: MemberChange[];
}

/** The name member `id` had at commit `seq`, or failing that the newest name it had. */
export function memberName(changes: MemberChange[], id: string, seq: number): string | undefined {
  const then = MemberBook.before(changes, seq)?.members.find((m) => m.id === id);
  if (then) return then.name;
  for (let i = changes.length - 1; i >= 0; i--) {
    const m = changes[i].members.find((x) => x.id === id);
    if (m) return m.name;
  }
  return undefined;
}

/** Who made a change: a member by name (in a folder shared with a passphrase, a device), or this device's own member. */
export function whoLabel(c: { seq: number; device: string; signer?: string }, self: Self): string {
  if (!c.signer) return c.device === self.device ? 'This device' : c.device;
  if (c.signer === self.member) return c.device === self.device ? 'You' : `You, on ${c.device}`;
  return memberName(self.changes, c.signer, c.seq) ?? c.device;
}

/**
 * Who saved a version, as the Versions screen says it, within a sentence: a member by name, as Activity names them, and
 * this device's own member as you; where nobody signs, as in the vault or a folder shared with a passphrase, the device.
 */
export function savedBy(v: { seq: number; device: string; signer?: string }, self: Self): string {
  if (!v.signer) return v.device === self.device ? 'this device' : v.device;
  if (v.signer === self.member) return v.device === self.device ? 'you' : `you, on ${v.device}`;
  return memberName(self.changes, v.signer, v.seq) ?? v.device;
}

/** What a member change did, a sentence each: who started the folder, was invited, joined or was removed. */
export function memberEvents(before: Member[], after: Member[]): string[] {
  const out: string[] = [];
  const was = new Map(before.map((m) => [m.id, m]));
  const is = new Set(after.map((m) => m.id));
  for (const m of after) {
    const old = was.get(m.id);
    if (!old) {
      if (m.role === 'owner') out.push(`${m.name} started sharing this folder`);
      else if (m.follow) out.push(`A follow link, “${m.name}”, was made`);
      else if (m.capture) out.push(`A send-only key, “${m.name}”, was made`);
      else out.push(`${m.name} was invited to ${m.role === 'write' ? 'edit' : 'read'}`);
    } else if (m.pub && !old.pub) out.push(`${m.name} joined`);
  }
  for (const m of before) if (!is.has(m.id)) out.push(m.follow ? `The follow link “${m.name}” was removed` : m.capture ? `The send-only key “${m.name}” was removed` : `${m.name} was removed`);
  return out;
}

export interface ActivityRow {
  seq: number;
  time: number;
  /** Who did it; '' for a change to the members, which `text` says in full. */
  who: string;
  text: string;
  files: { path: string; kind: 'added' | 'changed' | 'deleted' }[];
}

/** The command line's rows for `items` (newest first): one per commit that changed files, one per member event. */
export function activityRows(items: Activity[], self: Self): ActivityRow[] {
  const out: ActivityRow[] = [];
  for (const a of items) {
    if (a.members) {
      for (const text of memberEvents(a.members.before, a.members.after)) out.push({ seq: a.seq, time: a.time, who: '', text, files: [] });
      continue;
    }
    const files = [
      ...a.changed.map((path) => ({ path, kind: 'changed' as const })),
      ...a.added.map((path) => ({ path, kind: 'added' as const })),
      ...a.deleted.map((path) => ({ path, kind: 'deleted' as const })),
    ];
    out.push({ seq: a.seq, time: a.time, who: whoLabel(a, self), text: changesLabel({ added: a.added.length, changed: a.changed.length, deleted: a.deleted.length }), files });
  }
  return out;
}

/** A file in a row of the Activity screen; `seq` is the newest commit of the row that touched it, which made the version to show. */
export interface RowFile {
  path: string;
  kind: 'added' | 'changed' | 'deleted';
  seq: number;
}

/** A row of the Activity screen: an operation, which is what Undo takes back, or one thing that happened to the members. */
export interface OperationRow {
  /** Its newest commit and its oldest. */
  seq: number;
  first: number;
  /** When its newest commit was made, and when its oldest was if that is more than a minute before. */
  time: number;
  began?: number;
  /** Who did it; '' for a change to the members, which `text` says in full. */
  who: string;
  text: string;
  /** Made on this device. */
  here: boolean;
  files: RowFile[];
  /** Those of its files that are in the settings folder. */
  settings: RowFile[];
}

/** `items` (newest first) by the operation they belong to, each a group where its newest commit is; a member change is one of its own. */
function operations(items: Activity[]): Activity[][] {
  const out: Activity[][] = [];
  let open: Activity[] | undefined;
  for (const a of items) {
    if (open && sentTogether(open.at(-1)!, a)) {
      open.push(a);
      continue;
    }
    const group = [a];
    out.push(group);
    if (!a.members) open = group;
  }
  return out;
}

/** What the commits of an operation, newest first, did to the files between them: changed ones first, then added and deleted. */
function netFiles(commits: Activity[]): RowFile[] {
  const files = new Map<string, { before: boolean; after: boolean; seq: number }>();
  for (const a of commits) {
    for (const kind of ['added', 'changed', 'deleted'] as const) {
      const before = kind !== 'added';
      for (const path of a[kind]) {
        const f = files.get(path);
        if (f) f.before = before;
        else files.set(path, { before, after: kind !== 'deleted', seq: a.seq });
      }
    }
  }
  const paths = [...files.keys()].sort();
  const of = (kind: RowFile['kind'], before: boolean, after: boolean) =>
    paths.flatMap((path): RowFile[] => {
      const f = files.get(path)!;
      return f.before === before && f.after === after ? [{ path, kind, seq: f.seq }] : [];
    });
  return [...of('changed', true, true), ...of('added', false, true), ...of('deleted', true, false)];
}

/**
 * The Activity screen's rows for `items` (newest first): one per operation, as Undo takes it back, and one per member
 * event. An operation that left every file as it was has no row, except the oldest while there is `more` to load: the
 * rest of it may have changed some.
 */
export function operationRows(items: Activity[], self: Self, o: { more: boolean; isSettings: (path: string) => boolean }): OperationRow[] {
  const out: OperationRow[] = [];
  const groups = operations(items);
  const unfinished = o.more ? groups.findLast((g) => !g[0].members) : undefined;
  for (const g of groups) {
    const [newest] = g;
    const oldest = g.at(-1)!;
    const here = newest.device === self.device && (!newest.signer || newest.signer === self.member);
    const row = { seq: newest.seq, first: oldest.seq, time: newest.time, here };
    if (newest.members) {
      for (const text of memberEvents(newest.members.before, newest.members.after)) out.push({ ...row, who: '', text, files: [], settings: [] });
      continue;
    }
    const all = netFiles(g);
    if (!all.length && g !== unfinished) continue;
    const count = (kind: RowFile['kind']) => all.filter((f) => f.kind === kind).length;
    out.push({
      ...row,
      ...(newest.time - oldest.time > 60_000 && { began: oldest.time }),
      who: whoLabel(newest, self),
      text: changesLabel({ added: count('added'), changed: count('changed'), deleted: count('deleted') }),
      files: all.filter((f) => !o.isSettings(f.path)),
      settings: all.filter((f) => o.isSettings(f.path)),
    });
  }
  return out;
}

/** When a row's change was made, where the list says `time` for its newest commit: "14:02 to 14:11" when it took a while. */
export const spanLabel = (r: Pick<OperationRow, 'began'>, time: string) => (r.began === undefined ? time : `${timeLabel(r.began)} to ${time}`);

/** The line that `n` settings files are gathered under, below a row's other files when it has some. */
export const settingsLine = (n: number, after: boolean) => `${after ? 'and ' : ''}${plural(n, 'settings file')}`;

export const NEW_ABOVE = 'Everything above is new since you last looked';

/**
 * The place in `rows` of the first one not made since this device showed commit `seen`, for a line above it. None the
 * first time, when nothing from elsewhere is newer, and when the history ends before `seen`, as that of another storage may.
 */
export function newAbove(rows: OperationRow[], seen: number | undefined, lastSeq: number): number | undefined {
  if (seen === undefined || seen > lastSeq) return undefined;
  const at = rows.findIndex((r) => r.seq <= seen);
  return rows.slice(0, Math.max(0, at)).some((r) => !r.here) ? at : undefined;
}

/** Rows that are enough to stop loading more by itself, and the pages one go loads at most to get them. */
export const FEW_ROWS = 10;
const PAGES_AT_ONCE = 5;

/** "Lan", "Lan and Tom", "Lan, Tom and 2 others". */
function names(list: string[]): string {
  if (list.length <= 2) return list.join(' and ');
  return `${list.slice(0, 2).join(', ')} and ${plural(list.length - 2, 'other')}`;
}

/**
 * The line after a sync of the shared folder `folder` that brought in other people's changes, like "Lan changed 3
 * notes in “Family”": everyone together, each file once. '' when only this device's own member (on its other devices)
 * changed something, or nothing came in.
 */
export function arrivalLine(folder: string, arrivals: Arrival[], self: Self): string {
  const others = arrivals.filter((a) => (a.signer ? a.signer !== self.member : a.device !== self.device));
  if (!others.length) return '';
  const who = [...new Set(others.map((a) => (a.signer ? (a.name ?? a.device) : a.device)))];
  const paths = [...new Set(others.flatMap((a) => a.paths))];
  return `${names(who)} changed ${plural(paths.length, kindNoun(paths))} in “${folder}”`;
}

/** Commits of one device no further apart than this are told as one arrival. */
const TOGETHER_MS = 10 * 60_000;
const ARRIVALS_LISTED = 5;

/** A piece of a line: words, or a file to open by its `name`. */
export type Piece = string | { path: string; name: string };

/**
 * What came in lately from the vault's other devices, newest first, a line each: "From iPhone, 2 minutes ago: Groceries,
 * 2026-12-22 and 3 more". `device` is this device, whose own changes are left out, and `here` says whether a file is on
 * it now, so that one deleted or moved since is not offered to open. Files deleted there are only told of when nothing
 * else came in.
 */
export function recentArrivals(arrivals: Arrival[], o: { device: string; configDir: string; here: (path: string) => boolean; now: number }): Piece[][] {
  const groups: { device: string; newest: number; oldest: number; deleted: Map<string, boolean> }[] = [];
  for (const a of [...arrivals].sort((x, y) => y.time - x.time)) {
    if (a.device === o.device) continue;
    let g = groups.find((x) => x.device === a.device && x.oldest - a.time <= TOGETHER_MS);
    if (!g) groups.push((g = { device: a.device, newest: a.time, oldest: a.time, deleted: new Map() }));
    g.oldest = a.time;
    const deleted = new Set(a.deleted);
    // The newest commit comes first, and says what became of the file.
    for (const path of a.paths) if (!g.deleted.has(path)) g.deleted.set(path, deleted.has(path));
  }
  return groups.slice(0, ARRIVALS_LISTED).map((g) => {
    const paths = [...g.deleted.keys()];
    const settings = paths.filter((p) => isInside(o.configDir, p));
    const files = paths.filter((p) => !isInside(o.configDir, p));
    // One deleted there can still be here, when the user kept it: it did not come in.
    const came = files.filter((p) => !g.deleted.get(p));
    const open = came.filter(o.here);
    const shown = open.length > 3 ? 2 : open.length;
    const items: Piece[] = open.slice(0, shown).map((path) => ({ path, name: noteName(path) }));
    if (open.length > shown) items.push(`${(open.length - shown).toLocaleString()} more`);
    if (settings.length) items.push(plural(settings.length, 'settings file'));
    if (!items.length) {
      if (came.length) items.push(`${plural(came.length, 'file')} not on this device now`);
      if (files.length > came.length) items.push(`${plural(files.length - came.length, 'file')} deleted`);
    }
    return [`From ${g.device}, ${agoText(o.now - g.newest)}: `, ...items.flatMap((item, i) => (i ? [i === items.length - 1 ? ' and ' : ', ', item] : [item]))];
  });
}

/**
 * The Activity of one place, a page at a time, newest first, read from a history that `open` gives once. A page that
 * is still loading when `reset` comes is dropped.
 */
export class ActivityPages<L> {
  look?: L;
  items: Activity[] = [];
  more = true;
  loading = false;
  private before?: number;
  private generation = 0;
  private open: () => Promise<L>;
  private page: (look: L, beforeSeq: number | undefined) => Promise<{ items: Activity[]; next?: number }>;

  constructor(open: () => Promise<L>, page: (look: L, beforeSeq: number | undefined) => Promise<{ items: Activity[]; next?: number }>) {
    this.open = open;
    this.page = page;
  }

  reset(): void {
    this.generation++;
    this.look = undefined;
    this.items = [];
    this.before = undefined;
    this.more = true;
    this.loading = false;
  }

  /** Loads the next page. False when nothing was added: one was loading already, there is no more, or `reset` came meanwhile. */
  async next(): Promise<boolean> {
    if (this.loading || !this.more) return false;
    const generation = this.generation;
    const current = () => generation === this.generation;
    this.loading = true;
    try {
      const look = this.look ?? (await this.open());
      if (!current()) return false;
      this.look = look;
      const page = await this.page(look, this.before);
      if (!current()) return false;
      this.items.push(...page.items);
      this.before = page.next;
      this.more = page.next !== undefined;
      return true;
    } finally {
      if (current()) this.loading = false;
    }
  }

  /**
   * Loads the next page, and the ones after it until `enough`: a few at most, so that a history made almost all in one
   * place is not read to its start unasked. `draw` is called as each begins to load.
   */
  async nextFew(enough: () => boolean, draw: () => void): Promise<void> {
    for (let n = 1; ; n++) {
      const loading = this.next();
      draw();
      if (!(await loading) || enough() || n === PAGES_AT_ONCE) return;
    }
  }
}
