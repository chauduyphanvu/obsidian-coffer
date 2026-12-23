// What Coffer adds to the menu of a file or folder. No Obsidian import, so it runs under plain Node tests.
import { conflictOriginal } from '../core/paths.ts';

export interface MenuEntry {
  does: 'compare' | 'history' | 'restore-earlier' | 'restore-deleted';
  title: string;
  icon: string;
}

/**
 * The entries for the file or folder at vault path `path`, in order. `syncs` is whether it does (`syncedPaths`): a path
 * that does not has nothing to show. `there` tells whether a file is in the vault.
 */
export function menuEntries({ path, folder, syncs }: { path: string; folder: boolean; syncs: boolean }, there: (path: string) => boolean): MenuEntry[] {
  if (!syncs) return [];
  if (folder) {
    return [
      { does: 'restore-earlier', title: 'Restore this folder to an earlier time', icon: 'history' },
      { does: 'restore-deleted', title: 'Restore deleted files from here', icon: 'archive-restore' },
    ];
  }
  const original = conflictOriginal(path);
  return [
    ...(original !== path && there(original) ? [{ does: 'compare', title: 'Compare the two versions and choose', icon: 'git-compare' } as const] : []),
    { does: 'history', title: 'Version history in Coffer', icon: 'history' },
  ];
}
