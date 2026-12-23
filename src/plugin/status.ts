// What a sync did, what went wrong and what a conflict leaves to choose, in words a user can act on.
// No Obsidian import, so it runs under plain Node tests.
import { WrongPassphraseError } from '../core/crypto.ts';
import { BranchClosedError, HistoryError, RemovedError, SafetyError, StorageGoneError, UnverifiedError, type MemberStanding, type SyncResult } from '../core/engine.ts';
import { lineDiff, type DiffRegion } from '../core/merge.ts';
import { ext } from '../core/paths.ts';
import { DAY } from '../core/retention.ts';
import { MissingFolderError } from '../core/scopedfs.ts';
import { errorText, firstSentence, plural } from '../core/text.ts';
import type { Deletes } from './deletes.ts';
import type { GuideTopic } from './guides.ts';
import type { Share, SiteSettings } from './settings.ts';
import { NotSendingError, OtherSenderError, VaultNotListedError } from './byproperty.ts';
import { dayLabel, momentLabel, timeLabel } from './restore.ts';
import { rejoinNeeds } from './shares.ts';

export function summarize(r: SyncResult): string {
  const parts = [
    r.pushed && `${r.pushed.toLocaleString()} sent`,
    r.pulled && `${r.pulled.toLocaleString()} received`,
    r.deletedLocal + r.deletedRemote && `${(r.deletedLocal + r.deletedRemote).toLocaleString()} deleted`,
    r.merged && `${r.merged.toLocaleString()} merged`,
    r.conflictCopies.length && plural(r.conflictCopies.length, 'conflict copy', 'conflict copies'),
    r.errors.length && `${r.errors.length.toLocaleString()} failed`,
  ].filter(Boolean);
  const left = r.deferred.length;
  if (!parts.length) return left ? `everything is up to date · ${plural(left, 'file')} left in storage` : 'everything is up to date';
  if (left) parts.push(`${left.toLocaleString()} left in storage`);
  return parts.join(', ');
}

export type Action = 'settings' | 'passphrase' | 'resolve-deletes' | 'files' | 'retry' | 'missing-folder' | 'accept-storage' | 'remove-unverified' | 'stop-sharing' | 'whats-shared' | 'repair' | 'switch-main' | 'start-again';

export interface Problem {
  /** A notice is shown once per id, so the same problem does not nag on every sync. */
  id: string;
  /** Critical: sync is stopped or data is at risk. Warning: something needs a look, nothing is lost. */
  severity: 'critical' | 'warning';
  title: string;
  detail: string;
  action?: Action;
  files?: string[];
  /** For a sync paused before deleting many files: which ones. */
  deletes?: Deletes;
  /** The id of the shared folder it is about; its actions act on that one. None for the vault's own. */
  share?: string;
  /** The guide that explains it, where one truly does. */
  guide?: GuideTopic;
}

/** A shared folder's folder is gone from this vault. */
export function missingProblem(folder: string): Problem {
  return {
    id: 'missing-folder',
    severity: 'critical',
    title: 'Folder missing from this vault',
    detail:
      `There is no folder “${folder}” in this vault now, so this shared folder stopped syncing here. Nothing was deleted for the others who share it. ` +
      `Download it again to bring its files back into “${folder}”, or stop sharing it on this device.`,
    action: 'missing-folder',
  };
}

/**
 * A shared folder whose storage keys or passphrase (for one with members, this device's keys to it) this device no
 * longer has, as after its keychain was reset. Notes shared by a property have no link to join again with: only a new share.
 */
export function keysMissingProblem(share: Pick<Share, 'role' | 'memberKeysSecret'> & { property?: string }): Problem {
  return {
    id: 'share-keys',
    severity: 'critical',
    title: 'Keys missing on this device',
    detail:
      `This device no longer has the storage keys or ${share.memberKeysSecret ? 'its own keys' : 'the passphrase'} for this shared folder, so it does not sync here. ` +
      (share.property ? 'Stop sharing it on this device, then start a new share and invite people again.' : `Stop sharing it on this device, then join again with ${rejoinNeeds(share)}.`),
    action: 'settings',
  };
}

/** Files named in a problem's words, at most; the rest are counted. */
const NAMED = 10;

/** One path a line, the first `NAMED` of them, then how many more. */
const named = (paths: string[]) =>
  [...paths.slice(0, NAMED), ...(paths.length > NAMED ? [`and ${(paths.length - NAMED).toLocaleString()} more`] : [])].join('\n');

/**
 * What the last cleanup found storage no longer holds (`GcResult.missing`, `missingEarlier`), by vault path. Files whose
 * current version needs it are critical: only a device that still has them can store it again, and only while it does.
 * Files only earlier versions of which need it are a warning: nothing brings those versions back.
 */
export function lostProblems(lost: { current: string[]; earlier: string[] }): Problem[] {
  const out: Problem[] = [];
  const { current, earlier } = lost;
  if (current.length) {
    const one = current.length === 1;
    const them = one ? 'it' : 'them';
    out.push({
      id: `lost:${current.join('|')}`,
      severity: 'critical',
      title: `Data for ${plural(current.length, 'file')} is missing from storage`,
      detail:
        `Storage no longer holds data that ${one ? 'this file needs' : 'these files need'}, so other devices cannot download ${them}. ` +
        `Run Repair from a device that has ${them} to store ${one ? 'its' : 'their'} data again.\n${named(current)}`,
      action: 'repair',
      guide: 'lost-data',
    });
  }
  if (earlier.length) {
    const one = earlier.length === 1;
    out.push({
      id: `lost-earlier:${earlier.join('|')}`,
      severity: 'warning',
      title: `Earlier versions of ${plural(earlier.length, 'file')} can no longer be restored`,
      detail:
        `Storage no longer holds data that earlier versions of ${one ? 'this file need' : 'these files need'}. ` +
        `${one ? 'Its current version is' : 'Their current versions are'} whole and sync as before.\n${named(earlier)}`,
      guide: 'lost-data',
    });
  }
  return out;
}

/** A shared folder's problem, told apart from the vault's: its own id, and a title that names the folder, or the notes shared by a property. */
export function inShare(p: Problem, share: { id: string; folder: string; property?: string }): Problem {
  const what = share.property ? `Shared notes “${share.property}”` : `Shared folder “${share.folder}”`;
  return { ...p, id: `share:${share.id}:${p.id}`, title: `${what}: ${p.title}`, share: share.id };
}

/**
 * What one synced place (the vault, or a shared folder) has to report, worst first. Files changed here are only a
 * problem while the place only receives: once that is off, the next sync sends them.
 */
export function targetProblems(t: { failure?: Problem; found: Problem[]; conflictCopies: string[]; lastSuccess: number; readOnly: boolean }, now: number): Problem[] {
  const out: Problem[] = [];
  // A temporary failure (offline) only counts once it has gone on for a day.
  if (t.failure && t.failure.id !== 'offline') out.push(t.failure);
  if (t.failure) {
    const stale = staleProblem(t.lastSuccess, now);
    if (stale) out.push(stale);
  }
  out.push(...withConflicts(t.found, t.conflictCopies).filter((p) => t.readOnly || p.id !== 'unsent'));
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
}

/** `waiting`: nothing is wrong, and a change made here is still to be sent. */
export type Tone = 'ok' | 'waiting' | 'busy' | 'warning' | 'critical' | 'off';

/**
 * How a place stands with its storage. `sending`: whether a change made here `waits` to be sent, or all were `sent`;
 * undefined where neither can be said, as on a device that only receives, or before the first sync since the app started.
 */
export interface Standing {
  lastSuccess: number;
  offline: boolean;
  sending?: 'waits' | 'sent';
  /** The settings folder syncs too. No event tells of a change there, so only the notes are known to be `sent`. */
  settings?: boolean;
}

/** A synced place, as far as what is changed on this device goes. */
export interface Sender {
  /** Set to only receive. */
  readOnly: boolean;
  /** A shared folder with members: what this device is in it. */
  standing?: Pick<MemberStanding, 'mayWrite' | 'waiting'>;
  /** A change made here since its last sync is to be sent (`Unsent`). */
  changed: boolean;
  /** What its last finished sync left to look at. */
  found: Problem[];
  /** A sync finished since the app started, so what changed here while it was closed was seen. */
  synced?: boolean;
}

/** Whether what is changed here never leaves this device. A member's device that waits to be confirmed sends it once it is. */
export const keepsChanges = ({ readOnly, standing }: Pick<Sender, 'readOnly' | 'standing'>) => readOnly || (!!standing && !standing.mayWrite && !standing.waiting);

/** What a place's changes made here are (`Standing`). */
export function sendingOf(p: Sender): Standing['sending'] {
  if (keepsChanges(p)) return undefined;
  if (p.changed || p.found.some(isUnsentProblem)) return 'waits';
  return p.synced ? 'sent' : undefined;
}

/** The same for the vault and its shared folders together. */
export function sendingAll(vault: Sender, shares: Sender[]): Standing['sending'] {
  const all = [vault, ...shares];
  if (all.some((p) => sendingOf(p) === 'waits')) return 'waits';
  return !keepsChanges(vault) && all.every((p) => keepsChanges(p) || sendingOf(p)) ? 'sent' : undefined;
}

/**
 * One line for a shared folder: its worst problem; while it waits for the owner's device to let it send changes, that;
 * otherwise as for any place (`statusText`).
 */
export function shareLine(problems: Problem[], standing: Pick<MemberStanding, 'waiting' | 'owner'> | undefined, at: Standing, now: number): { text: string; tone: Tone } {
  if (standing?.waiting && !problems.some((p) => p.severity === 'critical')) return { text: waitingText(standing.owner), tone: 'warning' };
  return statusText(problems, at, now);
}

/** What a write member's device waits for until the owner's device confirms it; `owner` is the owner's name, '' when not known yet. */
export const waitingText = (owner: string) => `Waiting for ${owner ? `${owner}'s` : "the owner's"} device to confirm`;

/** When a sync last finished: the time alone when that was today, otherwise the day in front, like "yesterday 18:05". */
function syncedAt(time: number, now: number): string {
  const day = dayLabel(time, now);
  if (day === 'Today') return timeLabel(time);
  return `${day === 'Yesterday' ? 'yesterday' : day} ${timeLabel(time)}`;
}

/** One line for a synced place: its worst problem, or whether what was changed here is sent, whether it is offline and how much there is to review. */
export function statusText(problems: Problem[], { lastSuccess, offline, sending, settings }: Standing, now: number): { text: string; tone: Tone } {
  const critical = problems.filter((p) => p.severity === 'critical');
  if (critical.length) return { text: critical.length === 1 ? critical[0].title : `${plural(critical.length, 'problem')} need attention`, tone: 'critical' };
  const waits = !!lastSuccess && sending === 'waits';
  const at = lastSuccess && syncedAt(lastSuccess, now);
  const how = !at ? 'Not synced yet' : waits ? 'Changes to send' : sending === 'sent' ? `${settings ? 'All notes sent' : 'All sent'} · ${at}` : `Synced ${at}`;
  const review = problems.length ? `${plural(problems.length, 'thing', 'things')} to review` : '';
  return { text: [how, offline && 'offline', review].filter(Boolean).join(' · '), tone: problems.length ? 'warning' : waits ? 'waiting' : 'ok' };
}

/** The ribbon button beside a status line: its icon, and its label, which says first what pressing it does. */
export function ribbonButton({ text, tone }: { text: string; tone: Tone }, sending: Standing['sending']): { icon: string; label: string } {
  if (tone === 'critical' || tone === 'warning') return { icon: 'alert-triangle', label: `Sync: ${text}` };
  if (tone === 'off' || tone === 'busy') return { icon: 'refresh-cw', label: 'Sync now' };
  return { icon: sending === 'waits' ? 'upload-cloud' : sending === 'sent' ? 'check-circle' : 'refresh-cw', label: `Sync now (${text[0].toLowerCase()}${text.slice(1)})` };
}

/** A synced place as a run knows it: the vault ('' for its id), or a shared folder, which names its folder as it is now. */
export interface RunPlace {
  id: string;
  folder?: string;
  /** Notes shared by a property: their name, shown instead of a folder. */
  property?: string;
}

/**
 * Where a sync run is, place by place. The status bar has one line for the whole run, so it must not jump between
 * places that sync side by side: it follows the vault while that syncs, then says how many shared folders are still to
 * finish, and follows a shared folder only once it is the last one. Each place's own state is in `stateOf`.
 */
export class RunProgress {
  private places = new Map<string, { place: RunPlace; started: boolean; text: string }>();
  private ended = new Set<string>();

  /** The run is going to cover these places, none started yet. */
  plan(places: RunPlace[]): void {
    this.clear();
    for (const p of places) this.places.set(p.id, { place: p, started: false, text: '' });
  }

  start(p: RunPlace): void {
    this.known(p).started = true;
  }

  /** `text` is what the place is doing, like "Receiving 4 of 10". Anything a place says after it has ended is ignored. */
  say(p: RunPlace, text: string): void {
    if (this.ended.has(p.id)) return;
    const known = this.known(p);
    known.started = true;
    known.text = text;
  }

  end(p: RunPlace): void {
    this.places.delete(p.id);
    this.ended.add(p.id);
  }

  clear(): void {
    this.places.clear();
    this.ended.clear();
  }

  private known(p: RunPlace) {
    let known = this.places.get(p.id);
    if (!known) this.places.set(p.id, (known = { place: p, started: false, text: '' }));
    return known;
  }

  /** The line for the whole run. */
  line(): string {
    const vault = this.places.get('');
    if (vault) return vault.text || 'Syncing…';
    const shares = [...this.places.values()];
    if (shares.length > 1) return `Syncing ${plural(shares.length, 'shared folder')}…`;
    const [one] = shares;
    return one?.text ? `“${one.place.property || one.place.folder}”: ${one.text}` : 'Syncing…';
  }

  /** What the run is doing with the place, if it has not finished with it: 'syncing', or 'waiting' for its turn. */
  stateOf(id: string): 'syncing' | 'waiting' | undefined {
    const known = this.places.get(id);
    return known && (known.started ? 'syncing' : 'waiting');
  }
}

/** What the problems screen says when it lists nothing: all in sync, or what keeps that from being so. `settings` as in `Standing`. */
export function quietText(offline: boolean, waiting: boolean, settings = false): string {
  if (offline) return "Can't reach the storage, so changes made here are not sent and changes from other devices do not arrive. Sync tries again on its own.";
  return waiting ? 'Changes made here are waiting to be sent.' : settings ? 'All notes are in sync.' : 'Everything is in sync.';
}

/** The settings row for files left in storage: how many, once every synced place has said, otherwise only what the row is. */
export function leftInStorage(counts: (number | undefined)[]): string {
  const known = counts.filter((n): n is number => n !== undefined);
  return known.length === counts.length ? `${plural(known.reduce((a, n) => a + n, 0), 'file')} left in storage` : 'Files left in storage';
}

/** What "Keep all files" does with the `kept` files: those `left` over the download limit stay in storage instead of being copied back. */
export function keptNote(kept: number, left: number): string {
  const back = `${plural(kept - left, 'file')} will be copied back.`;
  if (!left) return back;
  const stay = `${plural(left, 'file')} over the download limit ${left === 1 ? 'stays' : 'stay'} in storage until you choose ${left === 1 ? 'it' : 'them'}.`;
  return kept > left ? `${back} ${stay}` : stay;
}

/** Probably temporary: no network, or the storage is busy. Not worth an alarm until it lasts. */
export const isTransient = (message: string) =>
  /fetch failed|network|offline|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|socket|Request failed|net::ERR_|could not connect|could not be found|not connected to the internet|HTTP (5\d\d|429)/i.test(message);

/**
 * Why a passphrase change failed. Every failure but `PassphraseUnknownError` leaves storage on the passphrase in use, so
 * it says so: the unknown case has words of its own, and the two must not read alike.
 */
export function passphraseFailure(e: unknown): string {
  const cause = errorText(e);
  return isTransient(cause) ? `The passphrase was not changed: can't reach the storage. Try again when it is back. (${cause})` : `The passphrase was not changed: ${cause}`;
}

/** What a shared folder with members tells about a failure: whether this device is the owner's, and the owner's name. */
export interface MemberContext {
  owner: boolean;
  ownerName: string;
}

/** What this device knows of a vault that storage no longer holds, from its last sync. */
export interface LastHeld {
  /** How many files the vault held. */
  files: number;
  /** Those that were not on this device, by path. */
  left: string[];
}

/** The problem of the vault's storage being gone (`describeFailure`), with what this device knows of it and what can be done from here. */
export function goneVault(p: Problem, held: LastHeld | undefined, lastSuccess: number, receivesOnly: boolean, now: number): Problem {
  const lines = [p.detail];
  if (held?.files && lastSuccess) lines.push(`It held ${plural(held.files, 'file')} when this device last synced, ${momentLabel(lastSuccess, now)}.`);
  if (receivesOnly) lines.push('This device only receives changes. If the vault is not coming back, start again on a device that also sends them.');
  return { ...p, detail: lines.join('\n'), action: 'start-again' };
}

/** What starting again from this device's files means, before a yes. `left` is how many files were only in storage. */
export function startAgainTexts(left: number): string[] {
  return [
    'A new synced vault is made in your storage from the files on this device.',
    'Older versions and deleted files can no longer be brought back.',
    ...(left
      ? [`${plural(left, 'file')} ${left === 1 ? 'was' : 'were'} only in storage and not on this device. ${left === 1 ? 'It is' : 'They are'} gone, unless another of your devices has ${left === 1 ? 'it' : 'them'}.`]
      : []),
    'Your other devices combine with this one when they next sync. Nothing on them is deleted, and where a file differs, both versions are kept. Settings are combined instead.',
    'If the old vault is back in storage by then, it is used as it is and nothing is written over it.',
  ];
}

/** A sync that threw, described. `member` is set for a shared folder with members, `share` for any shared folder. */
export function describeFailure(e: unknown, member?: MemberContext, share = false): Problem {
  const message = errorText(e);
  if (e instanceof MissingFolderError) return missingProblem(e.folder);
  // Also what opening a shared folder with members finds after a restart: the same problem either way.
  if (e instanceof StorageGoneError) {
    return share
      ? {
          id: 'storage-gone',
          severity: 'critical',
          title: "This shared folder's storage is gone",
          detail:
            'Sync is stopped. The storage it syncs to no longer holds it: its owner may have stopped sharing it, or the storage was emptied. ' +
            'The files in the folder stay on this device. If it is not coming back, remove it under Shared folders.',
          action: 'stop-sharing',
        }
      : {
          id: 'storage-gone',
          severity: 'critical',
          title: "The vault's storage is gone",
          detail:
            'Sync is stopped. The storage this vault syncs to no longer holds it: its key file, vault.json, is missing, as when the bucket or folder was emptied or deleted, or when its name in the settings was changed. ' +
            'Do not set up sync again until you know why. Your files on this device are untouched.',
          guide: 'safety-checks',
        };
  }
  if (e instanceof RemovedError) {
    return {
      id: 'removed',
      severity: 'critical',
      title: 'Removed by its owner',
      detail:
        'Its owner removed you, so it no longer syncs here. The files in the folder stay on this device. ' +
        'Stop sharing it on this device to keep them with the rest of this vault, or ask the owner for a new invite.',
      action: 'stop-sharing',
    };
  }
  if (e instanceof UnverifiedError) {
    const who = member?.ownerName ? `${member.ownerName}'s` : "The owner's";
    return {
      id: 'unverified',
      severity: 'critical',
      title: 'A change was not made by a member who may write to it',
      detail:
        'Its storage holds a change that no member who may change this folder made: someone who can reach the storage without being such a member wrote it, or it was damaged. ' +
        'It does not sync until that change is gone, and nothing from that change on was applied here. The files on this device are untouched. ' +
        (member?.owner
          ? 'Remove the changes that were not signed by a member, and syncing carries on.'
          : `${who} device can remove that change; syncing carries on once it has.`),
      guide: 'shared-folders',
      ...(member?.owner && { action: 'remove-unverified' as const }),
    };
  }
  if (e instanceof NotSendingError) {
    return {
      id: 'not-sending',
      severity: 'critical',
      title: 'This device only receives this vault’s changes',
      detail: 'Notes shared by a property are sent from a device that sends this vault’s changes, so nothing is sent from here. Turn off Only receive changes for this vault, or stop sharing them.',
      action: 'settings',
    };
  }
  if (e instanceof OtherSenderError) {
    return {
      id: 'other-sender',
      severity: 'critical',
      title: `Another of your devices (${e.device}) also sends these notes`,
      detail: 'Only one device can send notes shared by a property, so this one stopped. Stop sharing them on one of the two. If you renamed this device, sync now and it carries on.',
      action: 'retry',
    };
  }
  if (e instanceof VaultNotListedError) {
    return { id: 'not-listed', severity: 'critical', title: 'The vault looks empty', detail: `${e.message} Sync tries again once Obsidian lists the vault's files.`, action: 'retry' };
  }
  if (e instanceof SafetyError) {
    return {
      id: `deletes:${e.localDeletes}:${e.remoteDeletes}`,
      severity: 'critical',
      title: 'Sync paused before deleting many files',
      detail:
        `This sync would delete ${[e.localDeletes && `${plural(e.localDeletes, 'file')} on this device`, e.remoteDeletes && `${plural(e.remoteDeletes, 'file')} from storage`].filter(Boolean).join(' and ')}. ` +
        'If that was not you, keep the files: nothing is lost yet.',
      action: 'resolve-deletes',
      guide: 'safety-checks',
    };
  }
  if (e instanceof BranchClosedError) {
    return {
      id: 'branch-closed',
      severity: 'critical',
      title: 'This branch was closed',
      detail:
        'Sync is stopped. The branch this device is on was closed on another device, so nothing more is sent to it. ' +
        'Switch to the main line to carry on: this device then takes the main line’s files, and what it has not sent is merged in there or kept as a copy.',
      action: 'switch-main',
      guide: 'closed-branch',
    };
  }
  if (e instanceof HistoryError) {
    return {
      id: 'history',
      severity: 'critical',
      title: 'Storage was rolled back or replaced',
      detail:
        'Sync is stopped. What storage holds now is not what this device last saw there: part of the sync history was taken back or replaced. ' +
        'That is expected right after storage was restored from a backup or an older copy, and then this device can carry on from storage as it is. ' +
        `If nobody did that on purpose, leave sync stopped and find out who can reach your storage. The files on this device are untouched. (${message})`,
      action: 'accept-storage',
    };
  }
  if (e instanceof WrongPassphraseError || /wrong passphrase/i.test(message)) {
    return {
      id: 'passphrase',
      severity: 'critical',
      title: 'Wrong passphrase',
      detail: 'Sync is stopped. If the passphrase was changed on another device, enter the new one here.',
      action: 'passphrase',
    };
  }
  if (/HTTP 40[13]\b|AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId|refused the login/i.test(message)) {
    // A member did not choose its keys: they came with the invite, or with the owner's new keys since.
    const owner = member?.ownerName || 'the owner';
    return {
      id: 'access',
      severity: 'critical',
      title: 'The storage refused the access keys',
      detail:
        member && !member.owner
          ? `Sync is stopped. The storage keys this device has for this folder no longer work: ${owner} may have replaced them while this device was not syncing. Ask ${owner} for a new invite, or enter new keys under More… → Change storage keys on this device. (${message})`
          : `Sync is stopped. Check the keys, and that they may read and write this bucket or folder. If these keys may only read, turn on Only receive changes. (${message})`,
      action: 'settings',
    };
  }
  if (/NoSuchBucket/i.test(message)) {
    return { id: 'bucket', severity: 'critical', title: 'Bucket not found', detail: 'Sync is stopped. Check the bucket name and region.', action: 'settings' };
  }
  if (/holds a shared folder with members/i.test(message)) {
    return {
      id: 'members-format',
      severity: 'critical',
      title: 'Storage holds a shared folder with members',
      detail:
        'Sync is stopped. The storage set here now holds a shared folder whose members each join with an invite link of their own, not with a passphrase. ' +
        'To use it on this device, stop syncing it here and join again with an invite from its owner.',
      action: 'stop-sharing',
    };
  }
  if (/holds another shared folder than/i.test(message)) {
    return {
      id: 'other-share',
      severity: 'critical',
      title: 'Storage holds another shared folder',
      detail: `Sync is stopped. The storage this device reaches now holds another shared folder than the one it joined, so nothing was synced. Check its storage keys, or stop sharing it on this device. (${message})`,
      action: 'settings',
    };
  }
  if (/vault uses format/i.test(message)) {
    return { id: 'format', severity: 'critical', title: 'Update Coffer on this device', detail: `Another device uses a newer version. (${message})` };
  }
  if (/failed authentication|corrupted|tampered|is missing|cannot be read|gap before|inconsistent|wrong size|vanished/i.test(message)) {
    return {
      id: 'damaged',
      severity: 'critical',
      title: 'Synced data in storage is damaged',
      detail: `Sync is stopped so nothing gets overwritten. The files on this device are untouched; do not delete them. (${message})`,
    };
  }
  if (isTransient(message)) {
    return { id: 'offline', severity: 'warning', title: "Can't reach the storage", detail: `Sync tries again on its own. (${message})`, action: 'retry' };
  }
  return { id: `failed:${message}`, severity: 'critical', title: 'Sync failed', detail: message, action: 'retry' };
}

/**
 * Files a finished sync could not handle, and conflict copies still waiting for the user. `waitingFor`, the owner's
 * name, says the place may not send yet: a member's device the owner's has not confirmed. `suggestTo`, the owner's
 * name, says it is a member's that may only read, which can send what it changed as a suggestion.
 */
export function resultProblems(
  r: Pick<SyncResult, 'errors' | 'tooLarge' | 'unsent'>,
  conflictCopies: string[],
  maxFileSizeMB: number,
  waitingFor?: string,
  suggestTo?: string,
): Problem[] {
  const out: Problem[] = [];
  if (r.errors.length) {
    out.push({
      id: `failed-files:${r.errors.map((e) => e.path).join('|')}`,
      severity: 'critical',
      title: `${plural(r.errors.length, 'file')} could not sync`,
      detail: r.errors.map((e) => `${e.path}: ${e.message}`).join('\n'),
      files: r.errors.map((e) => e.path),
      action: 'files',
    });
  }
  const conflicts = conflictProblem(conflictCopies);
  if (conflicts) out.push(conflicts);
  if (r.tooLarge.length) {
    out.push({
      id: `too-large:${r.tooLarge.join('|')}`,
      severity: 'warning',
      title: `${plural(r.tooLarge.length, 'file')} too large to sync here`,
      detail:
        r.tooLarge.length === 1
          ? `Over the ${maxFileSizeMB} MB limit set on this device, so it is not synced to or from it. Raise the limit in settings to include it.`
          : `Over the ${maxFileSizeMB} MB limit set on this device, so they are not synced to or from it. Raise the limit in settings to include them.`,
      files: r.tooLarge,
      action: 'settings',
      guide: 'what-syncs',
    });
  }
  if (r.unsent.length) {
    const merged = "A file changed in storage as well is merged with the change made here; where that cannot be done, storage's version takes the name and this device's is kept beside it.";
    const owner = suggestTo || 'the owner';
    out.push({
      // One id however many files, so a device that is meant to keep local changes is told once.
      id: 'unsent',
      severity: 'warning',
      title: `${plural(r.unsent.length, 'file')} changed here, not sent`,
      detail:
        suggestTo !== undefined
          ? `You may only read this shared folder, so what is changed here stays here. Notes and canvases can be sent to ${owner} as a suggestion, for ${owner} to take in. ${merged}`
          : waitingFor !== undefined
            ? `This device sends changes once ${waitingFor ? `${waitingFor}'s` : "the owner's"} device confirms it; until then what is changed here stays here, and is sent then. ${merged}`
            : `This device only receives changes, so what is changed here stays here. ${merged} Turn off Only receive changes in settings to send them.`,
      files: r.unsent,
      action: 'files',
      ...(suggestTo === undefined && waitingFor === undefined && { guide: 'receives-only' as const }),
    });
  }
  return out;
}

function conflictProblem(conflictCopies: string[]): Problem | undefined {
  if (!conflictCopies.length) return undefined;
  return {
    id: `conflicts:${conflictCopies.join('|')}`,
    severity: 'warning',
    title: `${plural(conflictCopies.length, 'file')} changed on two devices`,
    detail: 'Both versions were kept: the copy has "(conflict …)" in its name. Resolve shows what differs and lets you choose what to keep.',
    files: conflictCopies,
    action: 'files',
    guide: 'conflicts',
  };
}

/** The vault's conflict copies, or a shared folder's (whose id `inShare` prefixes): the list offers to resolve each. */
export const isConflictProblem = (p: Problem) => /^(share:[^:]*:)?conflicts:/.test(p.id);

/** Files changed here and not sent, the vault's or a shared folder's. */
export const isUnsentProblem = (p: Problem) => /^(share:[^:]*:)?unsent$/.test(p.id);

/** What to check when storage refuses or can not be reached, in the words of that kind of storage; undefined for any other failure. */
function storageAdvice(cause: string, storageType: 's3' | 'webdav', write: boolean): string | undefined {
  const may = write ? 'read and write' : 'read';
  const advice: Record<string, string> = {
    access:
      storageType === 'webdav'
        ? `The server refused this user name and password. Check them, and that they may ${may} this folder.`
        : `The storage refused these keys. Check them, and that they may ${may} this bucket.`,
    bucket: 'Bucket not found. Check its name and the region.',
    offline: "Can't reach the storage. Check the address and the connection.",
  };
  return advice[describeFailure(new Error(cause)).id];
}

/** Why a storage check failed: what to check, then the storage's own words. */
export const connectError = (cause: string, storageType: 's3' | 'webdav', write = true): string =>
  `${storageAdvice(cause, storageType, write) ?? 'Connecting failed.'}\n${cause}`;

/** Why the website was not looked at or published: as `connectError` where storage is the reason. Coffer's own reasons say what to do already. */
export function publishError(cause: string, storageType: 's3' | 'webdav'): string {
  const advice = storageAdvice(cause, storageType, true);
  return advice ? `${advice}\n${cause}` : cause;
}

/** When the website was last published from here, and that a publish begun since did not finish, unless it is still `publishing`. */
export function publishedText(site: Pick<SiteSettings, 'lastPublished' | 'unfinished'>, publishing: boolean, now: number): string {
  const last = site.lastPublished ? `Last published ${momentLabel(site.lastPublished, now)}.` : 'Not published yet.';
  return site.unfinished && !publishing ? `${last} A publish ${momentLabel(site.unfinished, now)} did not finish.` : last;
}

/**
 * The notice when a shared folder was being added and its window was closed before the end: that it is here and in sync,
 * or why not. `error` is why it was not added, `problem` why its first sync did not go through.
 */
export function addedNotice(label: string, { error, problem }: { error?: string; problem?: Problem }): string {
  if (error !== undefined) return `“${label}” was not added. ${error}`;
  return problem ? `“${label}” was added, but it is not in sync yet. ${problem.title}. ${firstSentence(problem.detail)}` : `“${label}” was added and is in sync.`;
}

/** `problems` with the conflict entry made to match `conflictCopies` now, since copies are resolved between syncs. */
export function withConflicts(problems: Problem[], conflictCopies: string[]): Problem[] {
  return problems.flatMap((p) => (p.id.startsWith('conflicts:') ? (conflictProblem(conflictCopies) ?? []) : p));
}

/** Larger files are not read to be compared, only kept or replaced whole. */
export const MAX_COMPARE_BYTES = 2 * 1024 * 1024;

/** A file as it was shown: its bytes when no larger than `MAX_COMPARE_BYTES`, otherwise only its size and time. */
export interface Snapshot {
  size: number;
  mtime: number;
  data?: Uint8Array;
}

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether a file is still as it was shown; undefined stands for no file. */
export function unchangedSince(before: Snapshot | undefined, now: Snapshot | undefined): boolean {
  if (!before || !now) return !before && !now;
  if (before.data && now.data) return sameBytes(before.data, now.data);
  return before.size === now.size && before.mtime === now.mtime;
}

/** Why a conflict can only be settled by keeping whole files. */
export type WholeReason = 'missing' | 'same' | 'large' | 'binary' | 'structured' | 'different';

export type Comparison = { kind: 'lines'; regions: DiffRegion[] } | { kind: 'whole'; reason: WholeReason };

/** Files whose structure lines picked from two versions could break. */
const STRUCTURED = new Set(['json', 'canvas']);

/** Text with its byte order mark kept, so writing it back changes nothing; undefined for anything that is not text. */
export function asText(data: Uint8Array): string | undefined {
  try {
    const s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    return s.includes('\0') ? undefined : s;
  } catch {
    return undefined;
  }
}

/**
 * How the two sides of a conflict over `path` can be compared: change by change when both are text that a line
 * diff can follow, otherwise only as whole files. `mine` is this device's copy, `theirs` the file under the original name.
 */
export function compareConflict(path: string, mine: Snapshot, theirs: Snapshot | undefined): Comparison {
  const whole = (reason: WholeReason): Comparison => ({ kind: 'whole', reason });
  if (!theirs) return whole('missing');
  if (!mine.data || !theirs.data) return whole('large');
  if (sameBytes(mine.data, theirs.data)) return whole('same');
  const a = asText(mine.data);
  const b = asText(theirs.data);
  if (a === undefined || b === undefined) return whole('binary');
  if (STRUCTURED.has(ext(path))) return whole('structured');
  const regions = lineDiff(a, b);
  return regions ? { kind: 'lines', regions } : whole('different');
}

/** Failing quietly for a day is a problem in itself, even when each failure looked temporary. */
export function staleProblem(lastSuccess: number, now: number): Problem | undefined {
  if (!lastSuccess || now - lastSuccess < DAY) return undefined;
  return {
    id: 'stale',
    severity: 'critical',
    title: `Not synced since ${new Date(lastSuccess).toLocaleString()}`,
    detail: 'Changes on this device are not reaching your other devices, and theirs are not arriving here.',
    action: 'retry',
  };
}
