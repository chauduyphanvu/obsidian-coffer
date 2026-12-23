// The window behind "Get something back…". What it offers is decided in getback.ts, and each choice opens what a command does.
import { FuzzySuggestModal, Modal, type App, type TFile } from 'obsidian';
import { happenings, type Happened } from './getback.ts';
import type CofferPlugin from './main.ts';
import { RestoreEarlierModal, VersionsModal } from './timemachine.ts';
import { choice } from './ui.ts';

export class GetBackModal extends Modal {
  private plugin: CofferPlugin;
  /** Closes what covers the workspace, for the one choice that opens a tab there. */
  private uncover?: () => void;

  constructor(app: App, plugin: CofferPlugin, uncover?: () => void) {
    super(app);
    this.plugin = plugin;
    this.uncover = uncover;
  }

  onOpen(): void {
    const { app, plugin, contentEl } = this;
    this.modalEl.addClass('coffer-modal');
    this.setTitle('What happened?');
    const syncs = plugin.syncedPaths();
    const file = app.workspace.getActiveFile();
    const open = file && syncs(file.path) ? file.path : undefined;
    const versions = (path: string) => new VersionsModal(app, plugin, path).open();
    const then: Record<Happened['what'], () => void> = {
      text: () => (open === undefined ? new FileSuggest(app, app.vault.getFiles().filter((f) => syncs(f.path)), versions).open() : versions(open)),
      deleted: () => plugin.openDeleted(),
      change: () => plugin.openActivity(),
      earlier: () => new RestoreEarlierModal(app, plugin, '').open(),
      look: () => {
        this.uncover?.();
        void plugin.openRewind();
      },
    };
    for (const h of happenings(open)) {
      choice(contentEl, h.title, h.hint, () => {
        this.close();
        then[h.what]();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Picks one of `files`, the last edited first. */
class FileSuggest extends FuzzySuggestModal<TFile> {
  private files: TFile[];
  private chosen: (path: string) => void;

  constructor(app: App, files: TFile[], chosen: (path: string) => void) {
    super(app);
    this.files = files.sort((a, b) => b.stat.mtime - a.stat.mtime);
    this.chosen = chosen;
    this.setPlaceholder('Which note was it?');
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.chosen(file.path);
  }
}
