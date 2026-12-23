// Which files a sync paused before deleting would delete, in words: how many in each folder, and who deleted them and
// when. No Obsidian import, so it runs under plain Node tests.
import type { Arrival, RefusedDeletes } from '../core/engine.ts';
import { below } from '../core/scopedfs.ts';
import { plural } from '../core/text.ts';
import { momentLabel } from './restore.ts';
import type { Share } from './settings.ts';
import { vaultPath } from './shares.ts';

/** The files, by vault path and in path order. */
export interface Deletes {
  /** On this device. `by` is who deleted one elsewhere, as in "Deleted on iPhone" or "Deleted by Lan", and when. */
  here: { path: string; by?: { who: string; time: number } }[];
  /** In storage. */
  there: string[];
}

const FOLDERS_SHOWN = 5;
const WHO_SHOWN = 3;
/** Deletions closer together than this are told as one moment. */
const AT_ONCE_MS = 60_000;

/** This device's own member, on another of its devices, is told by that device: "by Vu" would read as someone else. */
const who = (a: Arrival, member?: string) => (a.signer && a.signer !== member ? `by ${a.name ?? a.device}` : `on ${a.device}`);

/** What a refused sync of `share`, or of the vault, would have deleted. `member` is this device's member in the share. */
export function deletesIn(share: Share | undefined, files: RefusedDeletes, member?: string): Deletes {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    here: files.here.map((f) => ({ path: vaultPath(share, f.path), ...(f.by && { by: { who: who(f.by, member), time: f.by.time } }) })).sort((a, b) => order(a.path, b.path)),
    there: files.there.map((path) => vaultPath(share, path)).sort(order),
  };
}

/**
 * How many of `paths` are in each folder, the biggest first and the rest counted: "Archive: 1,180, Daily: 24". `base` is
 * the shared folder they are all in, whose own folders are then told apart; '' for the vault.
 */
export function folderCounts(paths: string[], base = ''): string {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const inside = below(base, path);
    const slash = inside.indexOf('/');
    const folder = [base, slash < 0 ? '' : inside.slice(0, slash)].filter(Boolean).join('/');
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  const all = [...counts].sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1));
  // One more folder takes no more room than saying that there is one more.
  const shown = all.length > FOLDERS_SHOWN + 1 ? all.slice(0, FOLDERS_SHOWN) : all;
  const rest = all.slice(shown.length);
  return [
    ...shown.map(([folder, n]) => `${folder || 'Not in a folder'}: ${n.toLocaleString()}`),
    ...(rest.length ? [`${plural(rest.length, 'other folder')}: ${rest.reduce((sum, [, n]) => sum + n, 0).toLocaleString()}`] : []),
  ].join(', ');
}

/** Who deleted the files that are still here, and when: "Deleted on MacBook Pro today at 14:02". '' when that is not known of any. */
export function deletedBy(files: Deletes['here'], now: number): string {
  const by = new Map<string, { n: number; first: number; last: number }>();
  for (const { by: b } of files) {
    if (!b) continue;
    const g = by.get(b.who) ?? { n: 0, first: b.time, last: b.time };
    by.set(b.who, { n: g.n + 1, first: Math.min(g.first, b.time), last: Math.max(g.last, b.time) });
  }
  const all = [...by].sort(([a, g], [b, h]) => h.n - g.n || (a < b ? -1 : 1));
  if (!all.length) return '';
  const told = ([name, g]: (typeof all)[number]) => `${name}${g.last - g.first > AT_ONCE_MS ? ', the last' : ''} ${momentLabel(g.last, now)}`;
  if (all.length === 1 && all[0][1].n === files.length) return `Deleted ${told(all[0])}`;
  const rest = all.slice(WHO_SHOWN).reduce((n, [, g]) => n + g.n, 0);
  const parts = all.slice(0, WHO_SHOWN).map((g, i) => `${g[1].n.toLocaleString()} ${i ? '' : 'deleted '}${told(g)}`);
  return [...parts, ...(rest ? [`${rest.toLocaleString()} elsewhere`] : [])].join('; ');
}
