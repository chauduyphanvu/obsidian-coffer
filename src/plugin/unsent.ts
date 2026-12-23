// Which synced places wait to send a change made on this device, so that the status line can say when it is safe to
// close the app. No Obsidian import, so it runs under plain Node tests.
import type { FileStat } from '../core/types.ts';

/**
 * Whether the next sync has something to send for a file, `here` as it is on this device now (null: not here) and `held`
 * as the last sync left it, which is also how a sync leaves what it writes itself. `stays`: left in storage on purpose,
 * so that its not being here is no deletion.
 */
export function toSend(here: FileStat | null, held: FileStat | undefined, stays: boolean): boolean {
  if (!here) return !!held && !stays;
  return !held || held.size !== here.size || held.mtime !== here.mtime;
}

interface Place {
  /** Files that changed, by their path in the place, not looked at yet. None are kept once it `waits`. */
  seen: Set<string>;
  waits: boolean;
  /** What the sync now running for the place took with it, for when it fails. */
  sending?: { seen: Set<string>; waits: boolean };
}

/**
 * The places, the vault ('') or a shared folder (its id), with a change to send. The vault's events name files that a
 * sync has nothing to send for as well, its own writes among them, so a file only counts once it was looked at.
 */
export class Unsent {
  private places = new Map<string, Place>();

  private of(id: string): Place {
    let p = this.places.get(id);
    if (!p) this.places.set(id, (p = { seen: new Set(), waits: false }));
    return p;
  }

  /** The file at `path` in the place changed. */
  note(id: string, path: string): void {
    const p = this.of(id);
    if (!p.waits) p.seen.add(path);
  }

  /** Whether the place has a change to send, as far as the files were looked at. */
  waits(id: string): boolean {
    return !!this.places.get(id)?.waits;
  }

  /** A sync of the place begins. What changes from now on is for the next one. */
  started(id: string): void {
    const p = this.of(id);
    p.sending = { seen: p.seen, waits: p.waits };
    p.seen = new Set();
    p.waits = false;
  }

  /** The sync that `started` sent what there was. */
  sent(id: string): void {
    this.of(id).sending = undefined;
  }

  /** The sync that `started` failed: all it took still waits. */
  failed(id: string): void {
    const p = this.of(id);
    if (!p.sending) return;
    p.waits ||= p.sending.waits;
    p.seen = p.waits ? new Set() : new Set([...p.sending.seen, ...p.seen]);
    p.sending = undefined;
  }

  /**
   * Has `look` say, for each place, whether a sync of it has something to send for any of the files that changed there.
   * Stops while a sync is `running`: its own writes can not be told from an edit before it ends. Resolves to whether a
   * place now waits that did not.
   */
  async settle(look: (id: string, paths: Set<string>) => Promise<boolean>, running: () => boolean): Promise<boolean> {
    let began = false;
    for (;;) {
      const next = running() ? undefined : [...this.places].find(([, p]) => p.seen.size);
      if (!next) return began;
      const [id, p] = next;
      const paths = p.seen;
      p.seen = new Set();
      const waits = await look(id, paths);
      if (running()) {
        for (const path of paths) this.note(id, path);
        return began;
      }
      if (!waits) continue;
      p.waits = true;
      p.seen = new Set();
      began = true;
    }
  }
}
