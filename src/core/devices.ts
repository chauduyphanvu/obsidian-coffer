// Each device keeps a small encrypted record of how far it has got, so any device can tell whether the others keep up.
// No Obsidian import, so it runs under plain Node tests.
import { pool, utf8 } from './bytes.ts';
import type { RepoView } from './engine.ts';
import type { Repo } from './repo.ts';
import { DAY } from './retention.ts';
import { plural } from './text.ts';

const PREFIX = 'dev/';
const QUIET_AFTER = 7 * DAY;
const HEARTBEAT_EVERY = 30 * 60_000;
/** Sooner than `HEARTBEAT_EVERY` once this device has seen commits since its last heartbeat, so others' count of how far behind it is stays fresh. */
const MOVED_EVERY = 5 * 60_000;

/** What a device writes about itself. */
interface Heartbeat {
  name: string;
  platform: string;
  version: string;
  time: number;
  /** The newest commit it had seen, and that commit's digest when its state held one. */
  seq: number;
  head?: string;
  /** The branch it is on, by id; absent on the main line. `seq` and `head` are of that line. */
  line?: string;
}

export type DeviceState = 'current' | 'behind' | 'quiet' | 'diverged';

export interface DeviceStatus {
  name: string;
  platform: string;
  version: string;
  lastSeen: number;
  /** Commits it has not seen yet, as far as this device can tell. */
  behind: number;
  isSelf: boolean;
  state: DeviceState;
  /** The branch it is on, by id; undefined on the main line. `behind` is 0 for a device on another line than this one. */
  line?: string;
}

/** Keyed with the vault key, so storage cannot test a guessed device name, and safe as an object key whatever the name holds. */
export async function deviceKey(repo: Repo, name: string): Promise<string> {
  return PREFIX + (await repo.chunkId(utf8.encode(name)));
}

function parse(v: unknown): Heartbeat | null {
  const r = v as Partial<Heartbeat> | null;
  const ok =
    !!r &&
    typeof r.name === 'string' &&
    typeof r.platform === 'string' &&
    typeof r.version === 'string' &&
    typeof r.time === 'number' &&
    typeof r.seq === 'number' &&
    r.seq >= 0 &&
    (r.head === undefined || typeof r.head === 'string') &&
    (r.line === undefined || typeof r.line === 'string');
  return ok ? (r as Heartbeat) : null;
}

/** Costs one write. Resolves to the newest commit it says this device has seen, for `heartbeatDue`. */
export async function writeHeartbeat(view: RepoView, info: { platform: string; version: string }): Promise<number> {
  const { repo, st, cfg, now } = view;
  const record: Heartbeat = { name: cfg.deviceName, platform: info.platform, version: info.version, time: now, seq: st.lastSeq };
  if (st.head) record.head = st.head;
  if (st.line) record.line = st.line.id;
  await repo.writeDoc(await deviceKey(repo, cfg.deviceName), record);
  return record.seq;
}

/** Costs one list and one read per record, the reads in parallel. */
export async function listDevices(view: RepoView): Promise<DeviceStatus[]> {
  const { repo, st, cfg, now } = view;
  const docs = await repo.listDocs(PREFIX);
  const records: (Heartbeat | null)[] = new Array<Heartbeat | null>(docs.length).fill(null);
  await pool(docs, cfg.concurrency, async (doc, i) => {
    try {
      records[i] = parse(await repo.readDoc(doc.key));
    } catch {
      // One record that cannot be read must not hide the others.
    }
  });
  return records
    .filter((r): r is Heartbeat => r !== null)
    .map((r): DeviceStatus => {
      const isSelf = r.name === cfg.deviceName;
      // This device's own record can be older than the view, which has just been brought up to date.
      // Numbers of two lines do not compare.
      const together = r.line === st.line?.id;
      const behind = isSelf || !together ? 0 : Math.max(0, st.lastSeq - r.seq);
      const diverged = !isSelf && together && !!st.head && !!r.head && r.seq === st.lastSeq && r.head !== st.head;
      const state: DeviceState = diverged ? 'diverged' : isSelf ? 'current' : now - r.time > QUIET_AFTER ? 'quiet' : behind ? 'behind' : 'current';
      return { name: r.name, platform: r.platform, version: r.version, lastSeen: r.time, behind, isSelf, state, ...(r.line && { line: r.line }) };
    })
    .sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || b.lastSeen - a.lastSeen || (a.name < b.name ? -1 : 1));
}

/** For a device that is gone for good. One that still syncs writes its record again at its next sync. */
export async function forgetDevice(view: RepoView, name: string): Promise<void> {
  if (name === view.cfg.deviceName) throw new Error('This device cannot be forgotten: it would write its record again at its next sync');
  await view.repo.deleteDoc(await deviceKey(view.repo, name));
}

/** The heartbeat an app session last wrote: when, and the newest commit it gave. */
export interface Beat {
  time: number;
  seq: number;
}

/**
 * Due when this app session has written none (`last` undefined), every 30 minutes, and 5 minutes after the last one once
 * this device has seen commits since it (`seq`, the newest it has seen now, differs from the one it gave).
 */
export const heartbeatDue = (last: Beat | undefined, now: number, seq: number): boolean =>
  !last || now - last.time > HEARTBEAT_EVERY || (seq !== last.seq && now - last.time >= MOVED_EVERY);

/** How long ago, in words. Another device's clock can run ahead of this one, so a negative span reads as now. */
export function agoText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${plural(minutes, 'minute')} ago`;
  if (minutes < 24 * 60) return `${plural(Math.floor(minutes / 60), 'hour')} ago`;
  return `${plural(Math.floor(minutes / (24 * 60)), 'day')} ago`;
}

/** `seenBeside`: when the device was last seen stands beside this already. */
export function statusText(d: DeviceStatus, now: number, seenBeside = false): string {
  switch (d.state) {
    case 'current':
      return 'Up to date';
    case 'behind': {
      if (seenBeside) return `${plural(d.behind, 'change')} behind`;
      // Counted from the other device's last record, so it says how old that is.
      const ago = agoText(now - d.lastSeen);
      return `${plural(d.behind, 'change')} behind${ago === 'just now' ? ' just now' : `, as of ${ago}`}`;
    }
    case 'quiet':
      return `Not seen for ${plural(Math.floor((now - d.lastSeen) / DAY), 'day')}`;
    case 'diverged':
      return `This device and ${d.name} disagree about the sync history. Run "Check synced data for damage".`;
  }
}

/**
 * `devices` brought up to date with `commits`, what they sent lately: a device's record is minutes old, and it holds at
 * least what it made itself. `lastSeq` is the newest commit, on the branch that all of `commits` are on, `line`.
 */
export function withCommits(devices: DeviceStatus[], commits: { seq: number; time: number; device: string }[], lastSeq: number, line?: string): DeviceStatus[] {
  return devices.map((d) => {
    const own = commits.filter((c) => c.device === d.name);
    if (!own.length || d.line !== line || d.state === 'diverged') return d;
    const behind = Math.min(d.behind, Math.max(0, lastSeq - Math.max(...own.map((c) => c.seq))));
    return { ...d, behind, lastSeen: Math.max(d.lastSeen, ...own.map((c) => c.time)), state: behind ? d.state : 'current' };
  });
}

/** Another device in a sentence: "iPhone has everything", "MacBook Air is 3 changes behind, last seen 2 hours ago". `line` is the branch this one is on. */
export function keepsUpText(d: DeviceStatus, now: number, line?: string): string {
  if (d.state === 'diverged') return statusText(d, now);
  const seen = `last seen ${agoText(now - d.lastSeen)}`;
  if (d.line !== line) return `${d.name} is on ${d.line ? 'another branch' : 'the main line'}, ${seen}`;
  // A device not seen for days has everything all the same, when nothing changed since.
  return d.behind ? `${d.name} is ${plural(d.behind, 'change')} behind, ${seen}` : `${d.name} has everything`;
}

export const statusTone = (d: DeviceStatus): 'ok' | 'warning' | 'critical' => (d.state === 'current' ? 'ok' : d.state === 'diverged' ? 'critical' : 'warning');
