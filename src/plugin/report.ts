// The report a person copies into a bug report: what this device's sync is, how it stands, and what its last runs did.
// No Obsidian import, so it runs under plain Node tests.
//
// Nothing private may be in it, so it is built the other way round from a filter: every word in it is one of the fixed
// words below, a number, a date or a checked version. Text from anywhere else (an error, a log line, a problem, a
// setting, the journal's file) only ever chooses between them.
import { WrongPassphraseError } from '../core/crypto.ts';
import { BranchClosedError, HistoryError, NoVaultError, PassphraseUnknownError, RemovedError, SafetyError, StorageGoneError, UnverifiedError } from '../core/engine.ts';
import { ext, vaultKey } from '../core/paths.ts';
import { MissingFolderError } from '../core/scopedfs.ts';
import { errorText, plural } from '../core/text.ts';
import { NotSendingError, OtherSenderError, VaultNotListedError } from './byproperty.ts';
import type { Why } from './changes.ts';
import { sizeLabel } from './restore.ts';
import { providerOf, type Settings, type Share } from './settings.ts';
import type { Problem } from './status.ts';

const OTHER = 'another error, whose words are left out';

type ErrorClass = abstract new (...args: never[]) => Error;

/** Errors told by their class: what they say may hold a name. */
const CLASSES: [ErrorClass, string][] = [
  [WrongPassphraseError, 'wrong passphrase'],
  [StorageGoneError, 'the key file, vault.json, is missing from storage'],
  [NoVaultError, 'storage holds no vault, and this device only receives'],
  [HistoryError, 'the history in storage is not the one this device saw'],
  [SafetyError, 'stopped before deleting many files'],
  [RemovedError, 'this device was removed from the shared folder'],
  [UnverifiedError, 'a change in storage that no member who may write made'],
  [BranchClosedError, 'the branch was closed on another device'],
  [PassphraseUnknownError, 'not known whether storage took the new passphrase'],
  [MissingFolderError, 'the shared folder is missing from this vault'],
  [VaultNotListedError, 'the list of files here is empty, so nothing was sent'],
  [NotSendingError, 'this device only receives, so it cannot send shared notes'],
  [OtherSenderError, 'another device also sends these notes'],
];

/** Coffer's own errors and log lines, and what systems say, by words that stand in them whatever name or path does too. */
const TEXTS: [RegExp, string][] = [
  [/^This device's sync state could not be read/, 'the sync state on this device could not be read, so it started from storage as it is'],
  [/^Remote vault changed; starting from a clean local state/, 'storage holds another vault than last time'],
  [/^Skipped snapshot/, 'skipped a snapshot'],
  [/^Could not take back commit/, 'could not take back a commit'],
  [/^Could not write the history index/, 'could not write the history index'],
  [/^Another device used this invite first/, 'another device used this invite first'],
  [/^Could not ask the owner's device to confirm/, "could not ask the owner's device to confirm this one"],
  [/^Could not tidy the shared folder's invites/, "could not tidy the shared folder's invites"],
  [/wrong passphrase/i, 'wrong passphrase'],
  [/no longer holds its vault|^The shared folder is (?:missing from|not in this) storage/, 'the key file, vault.json, is missing from storage'],
  [/^The vault key file, vault\.json, is missing from storage/, 'vault.json is missing from storage that still holds data'],
  [/^Storage holds no synced vault yet/, 'storage holds no vault, and this device only receives'],
  [/vault\.json, is damaged/, 'vault.json is damaged'],
  [/^Remote vault header (?:vanished|is missing)/, 'vault.json went missing while it was read'],
  [/holds a shared folder with members, which/, 'storage holds a shared folder with members'],
  [/vault uses format \d+/, 'the vault uses another format than this version reads'],
  [/holds another shared folder than/, 'storage holds another shared folder'],
  [/has no members \(format/, 'storage says the shared folder has no members'],
  [/are not ones Coffer uses/, 'chunk sizes that Coffer does not use'],
  [/are set to the same storage location|storage location already holds/, 'the storage location is used twice'],
  [/^This device only reads from storage/, 'this device only reads from storage'],
  [/failed authentication/, 'data in storage does not open with this key'],
  [/^Remote pack \S+ is missing/, 'a data object is missing from storage'],
  [/^Remote chunk .*(?:does not match its id|has the wrong size)/, 'data in storage is damaged'],
  [/^Compressed data unpacks to more/, 'compressed data unpacks to more than it should'],
  [/^Remote log has a gap/, 'the history in storage has a gap'],
  [/does not follow the commit before it/, 'a commit does not follow the one before it'],
  [/is not the one this device (?:saw|wrote)/, 'the history in storage is not the one this device saw'],
  [/taken at (?:a different|another) commit/, 'a snapshot of another commit'],
  [/is missing, though a snapshot was taken|^Storage is missing commit|^missing commit|member change it leads back to is missing/, 'a commit is missing from storage'],
  [/^Commit \d+ (?:is listed but )?cannot be read/, 'a commit cannot be read'],
  [/^Inline commit|^Unsupported commit envelope/, 'a commit in storage is cut short or not understood'],
  [/names another member list/, 'another member list than the one in force'],
  [/by a member who may (?:no longer )?write/, 'not written by a member who may write'],
  [/^Name differs only by case/, 'a name that differs only by upper and lower case'],
  [/^Remote entry for .* is inconsistent/, 'an entry in storage does not add up'],
  [/holds no key to sign|no longer has its keys|keys kept for this shared folder are damaged/, 'the keys to the shared folder are missing or damaged here'],
  [/^The saved member list .* is damaged/, 'the saved member list is damaged'],
  [/^“.*” only sends:/, 'notes shared by a property only send'],
  [/^Could not (?:write|move) /, 'a file could not be written here'],
  [/is not valid JSON|^Unexpected (?:token|end)|JSON Parse error/, 'text that is not valid JSON'],
  [/WebDAV refused the login/, 'the storage refused the login'],
  [/timed? ?out/i, 'timed out'],
  [/\boffline\b|not connected to the internet|network is (?:down|unreachable)|failed to fetch|fetch failed|load failed|network connection was lost|unable to resolve host/i, 'offline'],
  [/could not connect|could not be found|failed to connect/i, 'the server could not be reached'],
  [/connection (?:was )?(?:reset|closed|abort)/i, 'the connection was cut off'],
  [/\bcertificate\b|\bSSL\b|secure connection/i, 'no secure connection to the server'],
  [/^Request failed/, 'the request failed'],
];

/** Mistakes in the program itself, whose words may quote what they stumbled over. */
const PROGRAM = new Map(['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError'].map((name) => [name, `a ${name} in the program`]));

const words = (list: string) => list.trim().split(/\s+/);

const STATUSES = new Set(words('301 302 304 307 308 400 401 402 403 404 405 406 408 409 410 411 412 413 414 415 416 421 422 423 424 425 429 431 451 500 501 502 503 504 505 507 508 509 520 521 522 523 524 525 526 530'));

const CODES = new Set([
  // S3 and those who speak it.
  ...words(`AccessDenied AccountProblem AllAccessDisabled AuthorizationHeaderMalformed AuthorizationQueryParametersError BadDigest ConditionalRequestConflict
    EntityTooLarge EntityTooSmall ExpiredToken IncompleteBody InternalError InvalidAccessKeyId InvalidArgument InvalidBucketName InvalidDigest InvalidObjectState
    InvalidRange InvalidRequest InvalidSecurity InvalidToken KeyTooLongError MalformedXML MethodNotAllowed MissingContentLength MissingSecurityHeader NoSuchBucket
    NoSuchKey NoSuchUpload NotImplemented OperationAborted PermanentRedirect PreconditionFailed QuotaExceeded RequestTimeTooSkewed RequestTimeout ServiceUnavailable
    SignatureDoesNotMatch SlowDown TemporaryRedirect TooManyRequests Unauthorized XAmzContentSHA256Mismatch`),
  // Chromium.
  ...words(`ABORTED ADDRESS_INVALID ADDRESS_UNREACHABLE BLOCKED_BY_ADMINISTRATOR BLOCKED_BY_CLIENT CERT_AUTHORITY_INVALID CERT_COMMON_NAME_INVALID CERT_DATE_INVALID
    CERT_INVALID CLEARTEXT_NOT_PERMITTED CONNECTION_ABORTED CONNECTION_CLOSED CONNECTION_FAILED CONNECTION_REFUSED CONNECTION_RESET CONNECTION_TIMED_OUT
    CONTENT_LENGTH_MISMATCH EMPTY_RESPONSE FAILED HTTP2_PING_FAILED HTTP2_PROTOCOL_ERROR INCOMPLETE_CHUNKED_ENCODING INSUFFICIENT_RESOURCES INTERNET_DISCONNECTED
    INVALID_RESPONSE NAME_NOT_RESOLVED NAME_RESOLUTION_FAILED NETWORK_ACCESS_DENIED NETWORK_CHANGED NETWORK_IO_SUSPENDED PROXY_CONNECTION_FAILED QUIC_PROTOCOL_ERROR
    RESPONSE_HEADERS_TRUNCATED SOCKET_NOT_CONNECTED SSL_PROTOCOL_ERROR SSL_VERSION_OR_CIPHER_MISMATCH TIMED_OUT TOO_MANY_REDIRECTS TUNNEL_CONNECTION_FAILED UNEXPECTED`).map((c) => `net::ERR_${c}`),
  // Node and the system under it.
  ...words('EACCES EAGAIN EAI_AGAIN EBUSY ECONNABORTED ECONNREFUSED ECONNRESET EDQUOT EEXIST EHOSTUNREACH EIO EISDIR EMFILE ENAMETOOLONG ENETDOWN ENETUNREACH ENOENT ENOSPC ENOTDIR ENOTEMPTY ENOTFOUND EPERM EPIPE EPROTO EROFS ETIMEDOUT'),
]);

/** All a reason can say. */
const REASONS = new Set([OTHER, ...CLASSES.map(([, says]) => says), ...TEXTS.map(([, says]) => says), ...PROGRAM.values(), ...[...STATUSES].map((s) => `HTTP ${s}`), ...CODES]);
const MOST_REASONS = 4;

/** The status and error codes in a text. */
function codesIn(text: string): string[] {
  const out = new Set<string>();
  for (const [, status] of text.matchAll(/\bHTTP (\d{3})\b/g)) if (STATUSES.has(status)) out.add(`HTTP ${status}`);
  for (const word of text.match(/net::ERR_[A-Z0-9_]+|\w+/g) ?? []) if (CODES.has(word)) out.add(word);
  return [...out];
}

/** What an error, or a line of the engine's log, comes down to: only ever words of `REASONS`. */
export function reasonOf(e: unknown): string[] {
  const text = errorText(e);
  const out = new Set<string>();
  for (const [type, says] of CLASSES) if (e instanceof type) out.add(says);
  if (!out.size) for (const [like, says] of TEXTS) if (like.test(text)) out.add(says);
  for (const code of codesIn(text)) out.add(code);
  const program = e instanceof Error && !out.size ? PROGRAM.get(e.name) : undefined;
  if (program) out.add(program);
  return out.size ? [...out].slice(0, MOST_REASONS) : [OTHER];
}

/** Every problem id a screen can show, without what follows it (names, counts, an error's words). */
const PROBLEMS = new Set(
  words(`access branch-closed branch-unsent bucket conflicts damaged deletes failed failed-files format history location lost lost-earlier members-format missing-folder
    not-listed not-sending not-synced offline other-sender other-share passphrase read-only removed restore-unsent share-keys stale storage-gone too-large unmarked unsent
    unverified waiting`),
);
const OTHER_PROBLEM = 'another-problem';

/** The problem's id in its own place, which in a shared folder follows that folder's. */
const ownId = (p: Problem) => (p.share && p.id.startsWith(`share:${p.share}:`) ? p.id.slice(`share:${p.share}:`.length) : p.id);

function kindOf(p: Problem): string {
  const kind = ownId(p).split(':')[0];
  return PROBLEMS.has(kind) ? kind : OTHER_PROBLEM;
}

const EXTENSIONS = new Set(words('md canvas base txt pdf png jpg jpeg gif webp svg heic avif bmp mp3 m4a wav ogg flac mp4 mov mkv webm json css js csv docx xlsx pptx zip'));

/** Stands for a file, the same for the same one, and says nothing of its name but an ending that many files have. */
export function fileTag(path: string): string {
  let h = 0x811c9dc5;
  const key = vaultKey(path);
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
  const ending = ext(key);
  return h.toString(16).padStart(8, '0') + (EXTENSIONS.has(ending) ? `.${ending}` : '');
}

const isTag = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(\.[a-z0-9]+)?$/.test(v) && (v.length === 8 || EXTENSIONS.has(v.slice(9)));

/** The stand-ins of one report: files are numbered as they come up. */
class StandIns {
  private numbers = new Map<string, number>();

  name(tag: string): string {
    let n = this.numbers.get(tag);
    if (!n) this.numbers.set(tag, (n = this.numbers.size + 1));
    return `file ${n}${tag.slice(8)}`;
  }

  /** The first few of `tags`, and how many more there are. */
  list(tags: string[]): string {
    const shown = tags.slice(0, FILES_NAMED).map((t) => this.name(t));
    return `${shown.join(', ')}${tags.length > shown.length ? ` and ${(tags.length - shown.length).toLocaleString()} more` : ''}`;
  }
}
const FILES_NAMED = 5;

const WHY: Record<Why, string> = {
  edit: 'after a change here',
  poll: 'another device had changes',
  retry: 'tried again',
  start: 'when Obsidian started',
  manual: 'asked for',
  timer: 'by the timer',
  resume: 'back in Obsidian',
};

const COUNTS = { sent: 'sent', received: 'received', deletedHere: 'deleted here', deletedThere: 'deleted in storage', merged: 'merged', copies: 'kept as conflict copies', failed: 'could not sync' } as const;
type Counts = Partial<Record<keyof typeof COUNTS, number>>;

/** What one place's sync did, or several that came to the same (`repeats`). */
export interface Run {
  at: number;
  why: Why;
  ms: number;
  /** A shared folder's id, or '' for the vault. Only looked up: the report says its number. */
  place: string;
  did?: Counts;
  problem?: { kind: string; reason: string[] };
  /** Files that could not sync, by their tag. */
  files?: { tag: string; reason: string[] }[];
  /** The engine's log lines since the run before. */
  log?: string[][];
  /** How many runs this stands for, and when the last of them was, when there was more than one. */
  times?: number;
  until?: number;
}

/** A finished run, for the journal. `paths` are vault paths. */
export function runOf(
  at: Pick<Run, 'at' | 'why' | 'ms' | 'place'>,
  end: { sent: number; received: number; deletedHere: number; deletedThere: number; merged: number; copies: number; errors: { path: string; message: string }[] } | { problem: Problem; error: unknown },
  log: string[][] = [],
): Run {
  const run: Run = { ...at, ...(log.length && { log }) };
  if ('problem' in end) return { ...run, problem: { kind: kindOf(end.problem), reason: reasonOf(end.error) } };
  const { errors, ...did } = end;
  return { ...run, did: { ...did, failed: errors.length }, files: errors.slice(0, FILES_NAMED).map((e) => ({ tag: fileTag(e.path), reason: reasonOf(e.message) })) };
}

const nothing = (r: Run) => !r.problem && !r.log && !Object.values(r.did ?? {}).some(Boolean);
const timed = (r: Run) => r.why === 'timer' || r.why === 'poll';

/** Whether `r` says nothing that `last`, the run before it in the same place, does not: nothing new again, found by a timer, or the same failure tried again. */
function repeats(last: Run, r: Run): boolean {
  if (nothing(r)) return timed(r) && nothing(last) && timed(last);
  return r.why !== 'manual' && !r.log && !!r.problem && !!last.problem && r.problem.kind === last.problem.kind && r.problem.reason.join() === last.problem.reason.join();
}

const KEPT = 100;
const LOG_LINES = 5;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const whole = (v: unknown, max: number): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
const reasons = (v: unknown): string[] => {
  const known = Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string' && REASONS.has(r)).slice(0, MOST_REASONS) : [];
  return known.length ? known : [OTHER];
};
const LAST_TIME = 8.64e15 - 1;

/** A run as the journal keeps it, whatever it was made from: the file may have been edited, so nothing in it is taken at its word. */
function checked(v: unknown): Run | undefined {
  if (!isObject(v) || typeof v.place !== 'string' || typeof v.why !== 'string' || !Object.hasOwn(WHY, v.why)) return undefined;
  const at = whole(v.at, LAST_TIME);
  const ms = whole(v.ms, LAST_TIME);
  if (at === undefined || ms === undefined) return undefined;
  const run: Run = { at, why: v.why as Why, ms, place: v.place };
  if (isObject(v.did)) {
    run.did = {};
    for (const key of Object.keys(COUNTS) as (keyof typeof COUNTS)[]) {
      const n = whole(v.did[key], 1e9);
      if (n) run.did[key] = n;
    }
  }
  if (isObject(v.problem)) run.problem = { kind: typeof v.problem.kind === 'string' && PROBLEMS.has(v.problem.kind) ? v.problem.kind : OTHER_PROBLEM, reason: reasons(v.problem.reason) };
  if (Array.isArray(v.files)) {
    const files = v.files.filter((f): f is { tag: string; reason: unknown } => isObject(f) && isTag(f.tag)).slice(0, FILES_NAMED);
    if (files.length) run.files = files.map((f) => ({ tag: f.tag, reason: reasons(f.reason) }));
  }
  if (Array.isArray(v.log) && v.log.length) run.log = v.log.slice(0, LOG_LINES).map(reasons);
  const times = whole(v.times, 1e9);
  const until = whole(v.until, LAST_TIME);
  if (times && times > 1 && until !== undefined) Object.assign(run, { times, until });
  return run;
}

/** The last runs of this device's syncs, oldest first. */
export class Journal {
  private runs: Run[] = [];

  /** The journal as saved; a new one when there is none or it is damaged. */
  static parse(json: string | null): Journal {
    const j = new Journal();
    try {
      const saved: unknown = JSON.parse(json ?? '[]');
      if (Array.isArray(saved)) j.runs = saved.map(checked).filter((r) => r !== undefined).slice(-KEPT);
    } catch {
      // Damaged: started again.
    }
    return j;
  }

  serialize(): string {
    return JSON.stringify(this.runs);
  }

  /** Returns whether it is worth saving: not when it found nothing or came to the same as the run before it. */
  add(run: Run): boolean {
    const r = checked(run);
    if (!r) return false;
    const at = this.runs.findLastIndex((x) => x.place === r.place);
    const last = this.runs[at];
    if (last && repeats(last, r)) {
      this.runs.splice(at, 1);
      this.runs.push({ ...last, times: (last.times ?? 1) + 1, until: r.at });
      return false;
    }
    this.runs.push(r);
    if (this.runs.length > KEPT) this.runs.shift();
    return !nothing(r);
  }

  newestFirst(): Run[] {
    return [...this.runs].reverse();
  }
}

const two = (n: number) => String(n).padStart(2, '0');
const day = (t: Date) => `${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())}`;
const clock = (t: Date) => `${two(t.getHours())}:${two(t.getMinutes())}`;
const moment = (time: number) => `${day(new Date(time))} ${clock(new Date(time))}`;
function span(from: number, to: number): string {
  const [a, b] = [new Date(from), new Date(to)];
  return `${moment(from)} to ${day(a) === day(b) ? clock(b) : moment(to)}`;
}

/** What the report is made from, besides the journal. */
export interface Facts {
  now: number;
  coffer: string;
  obsidian: string;
  platform: string;
  configured: boolean;
  settings: Settings;
  here: { files: number; bytes: number };
  /** What the vault in storage held at this device's last sync; undefined before one. */
  there?: { files: number; bytes: number };
  /** The vault's other devices; undefined when storage did not say. */
  others?: number;
  problems: Problem[];
}

const PLATFORMS: Record<string, string> = { iOS: 'iPhone or iPad', Android: 'Android', macOS: 'macOS', Windows: 'Windows', Linux: 'Linux' };
const PROVIDER_NAMES = { r2: 'Cloudflare R2', b2: 'Backblaze B2', aws: 'Amazon S3', s3: 'other S3 storage', webdav: 'WebDAV' } as const;

const version = (v: unknown) => (typeof v === 'string' && /^\d{1,4}(\.\d{1,4}){1,3}$/.test(v) ? v : 'not known');
const onOff = (v: unknown) => (v === true ? 'on' : 'off');
/** A setting that is a number: as `say` has it, or `none` for 0. A settings file edited by hand may hold anything. */
const amount = (v: unknown, say: (n: string) => string, none = say('0')) => (typeof v !== 'number' || !Number.isFinite(v) ? 'not a number' : v ? say(v.toLocaleString()) : none);
const lines = (v: unknown) => (typeof v === 'string' ? v.split('\n').filter((l) => l.trim()).length : 0);
const filesAnd = (x: { files: number; bytes: number }) => `${plural(x.files, 'file')}, ${sizeLabel(x.bytes)}`;

function settingsLines(s: Settings): string[] {
  return [
    `Only receive changes: ${onOff(s.readOnly)}`,
    `Sync when Obsidian starts: ${onOff(s.syncOnStart)}`,
    `Sync after a change: ${amount(s.changeDelaySeconds, (n) => `${n} s`)}`,
    `Look for other devices' changes: ${amount(s.pollSeconds, (n) => `every ${n} s`, 'off')}`,
    `Full sync: ${amount(s.intervalMinutes, (n) => `every ${n} min`, 'off')}`,
    `Direct links between devices: ${onOff(s.liveLink)}${s.liveLink === true && s.liveStun ? ', across networks' : ''}`,
    `Settings folder: ${s.syncConfigDir === true ? 'synced' : 'not synced'}`,
    `Patterns left out: ${lines(s.exclude).toLocaleString()}`,
    `Changed on two devices: ${s.conflictStrategy === 'copy' ? 'keep both' : 'merge'}`,
    `Keep earlier versions: ${amount(s.retentionDays, (n) => `${n} days`)}`,
    `Clean up storage: ${amount(s.autoCleanDays, (n) => `every ${n} days`, 'only when asked')}`,
    `Largest file that syncs: ${amount(s.maxFileSizeMB, (n) => `${n} MB`, 'no limit')}`,
    `Leave in storage files over: ${amount(s.deferAboveMB, (n) => `${n} MB`, 'off')}`,
    `Keep those here while in use: ${amount(s.viewDays, (n) => `${n} days`, 'off')}, always in ${plural(lines(s.viewPins), 'folder')}`,
    `Requests at once: ${amount(s.concurrency, (n) => n)}`,
    `Compression: ${onOff(s.compression)}`,
    `On a branch: ${s.branchName ? 'yes' : 'no'}`,
  ];
}

function shareLine(x: Share, n: number): string {
  const role = x.role === 'owner' ? "this is the owner's device" : x.role === 'write' ? 'may write' : 'only reads';
  const kind = x.property ? 'notes shared by a property' : x.followUrl ? 'followed with a link' : x.memberKeysSecret ? `with members, ${role}` : 'opened with a passphrase';
  return [`Shared folder ${n}: ${kind}`, !x.followUrl && PROVIDER_NAMES[providerOf(x)], x.readOnly === true && 'set to only receive', x.missing === true && 'its folder is missing here'].filter(Boolean).join(', ');
}

/** The report, as plain text. */
export function reportText(f: Facts, journal: Journal): string {
  const { settings } = f;
  const files = new StandIns();
  const place = (id: string | undefined) => {
    if (!id) return 'vault';
    const at = settings.shares.findIndex((x) => x.id === id);
    return at < 0 ? 'a shared folder that is no longer here' : `shared folder ${at + 1}`;
  };
  const problem = (p: Problem): string => {
    const kind = kindOf(p);
    const said = kind === 'failed' ? reasonOf(ownId(p).slice('failed:'.length)) : codesIn(p.detail);
    const deleted = p.deletes && `${plural(p.deletes.here.length, 'file')} here, ${plural(p.deletes.there.length, 'file')} in storage`;
    return [`${place(p.share)}: ${kind}`, ...said, deleted, p.files?.length && `${plural(p.files.length, 'file')} (${files.list(p.files.map(fileTag))})`].filter(Boolean).join(', ');
  };
  const run = (r: Run): string[] => {
    const many = r.times ?? 1;
    const did = (Object.keys(COUNTS) as (keyof typeof COUNTS)[]).filter((k) => r.did?.[k]).map((k) => `${r.did![k]!.toLocaleString()} ${COUNTS[k]}`);
    const ended = r.problem ? `stopped: ${[...new Set([r.problem.kind, ...r.problem.reason])].join(', ')}` : did.join(', ') || 'nothing new';
    const what =
      nothing(r) && timed(r)
        ? `${plural(many, 'check')}, nothing new`
        : many > 1
          ? `${plural(many, 'try', 'tries')}, ${ended}`
          : `${WHY[r.why]}, ${(r.ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} s, ${ended}`;
    return [
      `${r.until === undefined ? moment(r.at) : span(r.at, r.until)}  ${place(r.place)}: ${what}`,
      ...(r.files ?? []).map((x) => `    ${files.name(x.tag)}: ${x.reason.join(', ')}`),
      ...(r.log ?? []).map((l) => `    log: ${l.join(', ')}`),
    ];
  };
  const runs = journal.newestFirst();
  const section = (title: string, body: string[]) => ['', title, ...body];
  return [
    `Coffer report, ${moment(f.now)}`,
    `Coffer ${version(f.coffer)}, Obsidian ${version(f.obsidian)}, ${Object.hasOwn(PLATFORMS, f.platform) ? PLATFORMS[f.platform] : 'another system'}`,
    ...(f.configured
      ? [
          `Storage: ${PROVIDER_NAMES[providerOf(settings)]}`,
          `Files here, without the settings folder: ${filesAnd(f.here)}`,
          `Files in storage at the last sync: ${f.there ? filesAnd(f.there) : 'not known'}`,
          `Other devices: ${f.others === undefined ? 'not known' : f.others.toLocaleString()}`,
          `Last sync that finished: ${typeof settings.lastSuccess === 'number' && settings.lastSuccess > 0 && settings.lastSuccess < LAST_TIME ? moment(settings.lastSuccess) : 'none'}`,
        ]
      : ['Sync is not set up on this device.', `Files here, without the settings folder: ${filesAnd(f.here)}`]),
    `Shared folders: ${settings.shares.length.toLocaleString()}`,
    ...settings.shares.map((x, i) => `  ${shareLine(x, i + 1)}`),
    ...section('Problems now', f.problems.length ? f.problems.map((p) => `  ${problem(p)}`) : ['  None']),
    ...section('Settings', settingsLines(settings).map((l) => `  ${l}`)),
    ...section('Last syncs, newest first', runs.length ? runs.flatMap(run).map((l) => `  ${l}`) : ['  None']),
  ].join('\n');
}

export const REPORT_INTRO =
  "This says how sync is doing on this device: versions, kind of storage, settings, counts, problems, and what the last syncs did. It leaves out the names of files, folders, devices and people, your storage's address, and every key and passphrase. Nothing is sent anywhere: copy it and paste it where you report the problem.";
