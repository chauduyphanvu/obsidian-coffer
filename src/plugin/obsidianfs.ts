import { TFile, TFolder, Vault, getLinkpath, requestUrl, type App, type TAbstractFile } from 'obsidian';
import { pool } from '../core/bytes.ts';
import { vaultKey } from '../core/paths.ts';
import { PROPERTY, readAlready, type Catalog } from './byproperty.ts';
import { loadState, removeState, saveState, writeWhole } from './statefile.ts';
import type { FolderFS } from '../core/scopedfs.ts';
import type { FileStat, LocalFile, StateStore } from '../core/types.ts';
import { splitContentType, uncachedHeaders, type Http } from '../stores/http.ts';

const CONFIG_RESCAN_MS = 5 * 60_000;

const toBuffer = (u: Uint8Array): ArrayBuffer =>
  (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? u.buffer : u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength)) as ArrayBuffer;

/** `requestUrl` goes through the app's native side, so it works on mobile where `fetch` is blocked by CORS. */
export const obsidianHttp: Http = async (req) => {
  // Only an upload's type is taken out of the headers: every other request goes out as it always has.
  const { contentType, headers } = req.method === 'PUT' ? splitContentType(req.headers) : { headers: uncachedHeaders(req) };
  const r = await requestUrl({
    url: req.url,
    method: req.method,
    headers,
    body: req.body && toBuffer(req.body),
    contentType: contentType ?? 'application/octet-stream',
    throw: false,
  });
  return { status: r.status, body: new Uint8Array(r.arrayBuffer) };
};

/** The vault's file or folder at `path`, which the vault may hold under the other Unicode form of its name. */
export function lookup(app: App, path: string): TAbstractFile | null {
  const v = app.vault;
  return v.getAbstractFileByPath(path) ?? v.getAbstractFileByPath(path.normalize('NFC')) ?? v.getAbstractFileByPath(path.normalize('NFD'));
}

export class ObsidianFS implements FolderFS {
  private app: App;
  private includeConfig: boolean;
  private mounts: () => string[];
  private configFiles?: { at: number; files: LocalFile[] };
  /** Folders known to exist in the vault, avoiding redundant `adapter.exists` calls on bulk writes. */
  private knownDirs = new Set<string>();
  /** Deduplicates concurrent `mkdir` calls for the same folder during parallel writes. */
  private makingDirs = new Map<string, Promise<void>>();

  /** `mounts` are the shared folders: tidying up after a removal never takes one away, even when it is left empty. */
  constructor(app: App, includeConfig: boolean, mounts: () => string[]) {
    this.app = app;
    this.includeConfig = includeConfig;
    this.mounts = mounts;
  }

  /** From the vault's own index, like `list`: no walk over the disk, and nothing outside the folder is looked at. */
  async listFolder(folder: string): Promise<LocalFile[] | null> {
    const root = lookup(this.app, folder);
    if (!(root instanceof TFolder)) return null;
    const out: LocalFile[] = [];
    Vault.recurseChildren(root, (f) => {
      if (f instanceof TFile) out.push({ path: f.path, size: f.stat.size, mtime: f.stat.mtime });
    });
    return out;
  }

  /** The settings folder is walked file by file, which is slow on phones, so its listing is reused for a few minutes. */
  forgetConfigListing(): void {
    this.configFiles = undefined;
  }

  /** The next listing walks the settings folder again. Its files fire no vault events, so until then changes there go unseen. */
  configListingDue(): boolean {
    return this.includeConfig && (!this.configFiles || Date.now() - this.configFiles.at > CONFIG_RESCAN_MS);
  }

  async list(): Promise<LocalFile[]> {
    const out: LocalFile[] = this.app.vault.getFiles().map((f) => ({ path: f.path, size: f.stat.size, mtime: f.stat.mtime }));
    if (!this.includeConfig) return out;
    if (this.configListingDue()) {
      const files: LocalFile[] = [];
      const adapter = this.app.vault.adapter;
      const walk = async (dir: string) => {
        const listing = await adapter.list(dir);
        await pool(listing.files, 8, async (path) => {
          const s = await adapter.stat(path);
          if (s?.type === 'file') files.push({ path, size: s.size, mtime: s.mtime });
        });
        const sub = listing.folders.filter((folder) => !folder.endsWith('/node_modules'));
        await pool(sub, 4, walk);
      };
      await walk(this.app.vault.configDir);
      this.configFiles = { at: Date.now(), files };
    }
    return out.concat(this.configFiles!.files);
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.app.vault.adapter.readBinary(path));
  }

  /** Ensures every parent folder of `path` exists; returns true when satisfied purely from the cache. */
  private async makeFolders(path: string, retry = true): Promise<boolean> {
    const slash = path.lastIndexOf('/');
    if (slash <= 0) return false;
    const parent = path.slice(0, slash);
    if (this.knownDirs.has(parent)) return true;
    const adapter = this.app.vault.adapter;
    const parts = parent.split('/');
    let dir = '';
    let skipped = false;
    for (let i = 0; i < parts.length; i++) {
      dir = i ? `${dir}/${parts[i]}` : parts[i];
      if (this.knownDirs.has(dir)) {
        skipped = true;
        continue;
      }
      let pending = this.makingDirs.get(dir);
      if (!pending) {
        const target = dir;
        pending = (async () => {
          if (!(await adapter.exists(target))) await adapter.mkdir(target);
          this.knownDirs.add(target);
        })().finally(() => {
          if (this.makingDirs.get(target) === pending) this.makingDirs.delete(target);
        });
        this.makingDirs.set(target, pending);
      }
      try {
        await pending;
      } catch (e) {
        this.knownDirs.clear();
        if (skipped && retry) return this.makeFolders(path, false);
        throw e;
      }
    }
    return false;
  }

  async write(path: string, data: Uint8Array, mtime?: number): Promise<FileStat> {
    const adapter = this.app.vault.adapter;
    const cached = await this.makeFolders(path);
    const buffer = toBuffer(data);
    const doWrite = () => writeWhole((p) => adapter.stat(p), path, data.length, () => adapter.writeBinary(path, buffer, mtime === undefined ? undefined : { mtime }));
    try {
      const s = await doWrite();
      return { size: s.size, mtime: s.mtime };
    } catch (e) {
      this.knownDirs.clear();
      if (cached) {
        try {
          await this.makeFolders(path);
          const s = await doWrite();
          return { size: s.size, mtime: s.mtime };
        } catch (e2) {
          await adapter.remove(path).catch(() => undefined);
          throw e2;
        }
      }
      // What is there is neither the old file nor the new one: gone, the next sync downloads it again; left, it would be taken for an edit made here.
      await adapter.remove(path).catch(() => undefined);
      throw e;
    }
  }

  async remove(path: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const file = lookup(this.app, path);
    // Goes wherever the user's "Deleted files" setting says: system trash, the vault's .trash, or gone.
    if (file) await this.app.fileManager.trashFile(file);
    else if (await adapter.exists(path)) await adapter.remove(path);
    await this.tidy(path);
  }

  /** Gone at once, past the trash: storage still holds the file. Its folder stays, also when empty. */
  async discard(path: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const file = lookup(this.app, path);
    if (file) await this.app.vault.delete(file);
    else if (await adapter.exists(path)) await adapter.remove(path);
  }

  /** Through the vault, so a tab showing the file follows it; links to it are left as they are, since the device that moved it updates them. */
  async rename(from: string, to: string): Promise<FileStat> {
    const adapter = this.app.vault.adapter;
    const cached = await this.makeFolders(to);
    const doRename = async () => {
      const file = lookup(this.app, from);
      if (file instanceof TFile) await this.app.vault.rename(file, to);
      else await adapter.rename(from, to);
    };
    try {
      await doRename();
    } catch (e) {
      this.knownDirs.clear();
      if (!cached) throw e;
      await this.makeFolders(to);
      await doRename();
    }
    await this.tidy(from);
    const s = await adapter.stat(to);
    if (!s) throw new Error(`Could not move ${from} to ${to}`);
    return { size: s.size, mtime: s.mtime };
  }

  /**
   * Tidies up the folders that `path` going away left empty, so a folder moved elsewhere does not linger as a husk. A
   * shared folder stays: without it the share would look deleted.
   */
  private async tidy(path: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    try {
      const mounts = new Set(this.mounts().map(vaultKey));
      for (let dir = path.slice(0, path.lastIndexOf('/')); dir && !mounts.has(vaultKey(dir)); dir = dir.slice(0, dir.lastIndexOf('/'))) {
        const listing = await adapter.list(dir);
        if (listing.files.length || listing.folders.length) break;
        // Non-recursive rmdir fails with EISDIR on desktop; the folder was just checked to be empty.
        await adapter.rmdir(dir, true);
        this.knownDirs.delete(dir);
      }
    } catch {
      // The file is gone, which is what matters.
    }
  }

  async stat(path: string): Promise<FileStat | null> {
    const s = await this.app.vault.adapter.stat(path);
    return s?.type === 'file' ? { size: s.size, mtime: s.mtime } : null;
  }
}

/** A state file in the plugin's folder, kept so that one cut short by the app stopping is never all there is (statefile.ts). */
export class PluginState implements StateStore {
  private app: App;
  private path: string;
  constructor(app: App, path: string) {
    this.app = app;
    this.path = path;
  }
  load(): Promise<string | null> {
    return loadState(this.app.vault.adapter, this.path);
  }
  save(data: string): Promise<void> {
    return saveState(this.app.vault.adapter, this.path, data);
  }
  remove(): Promise<void> {
    return removeState(this.app.vault.adapter, this.path);
  }
}

/** What Obsidian's metadata cache has read of the vault, for notes shared by a property (byproperty.ts): a first guess, which the files' bytes confirm. */
export class ObsidianCatalog implements Catalog {
  private app: App;
  private resolved = false;

  constructor(app: App) {
    this.app = app;
  }

  /** Obsidian has read the whole vault since the app started. */
  markReady(): void {
    this.resolved = true;
  }

  ready(): boolean {
    return this.resolved;
  }

  /** See `readAlready`. */
  readAlready(loadedLate: boolean): boolean {
    const cache = this.app.metadataCache;
    return readAlready(loadedLate, this.app.vault.getMarkdownFiles().map((f) => f.path), (p) => cache.getCache(p) !== null, (p) => Object.hasOwn(cache.resolvedLinks, p));
  }

  tagged(name: string): string[] {
    return this.app.vault.getMarkdownFiles().filter((f) => this.cacheSays(f, name)).map((f) => f.path);
  }

  /** Whether Obsidian read the properties of the note at `path` as saying share: <name>. */
  says(path: string, name: string): boolean {
    const file = lookup(this.app, path);
    return file instanceof TFile && this.cacheSays(file, name);
  }

  private cacheSays(file: TFile, name: string): boolean {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) return false;
    const want = name.normalize('NFC').trim().toLowerCase();
    const says = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && String(v).normalize('NFC').trim().toLowerCase() === want;
    return Object.entries(fm).some(([key, value]) => key.toLowerCase() === PROPERTY && (Array.isArray(value) ? value.some(says) : says(value)));
  }

  embeds(note: string): { original: string; target: string | null }[] {
    const file = lookup(this.app, note);
    if (!(file instanceof TFile)) return [];
    return (this.app.metadataCache.getFileCache(file)?.embeds ?? []).map((e) => ({ original: e.original, target: this.resolve(e.link, file.path) }));
  }

  resolve(link: string, from: string): string | null {
    return this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link), from)?.path ?? null;
  }
}
