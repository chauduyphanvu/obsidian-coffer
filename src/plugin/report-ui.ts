// The window that shows a report before it is copied. What stands in the report is decided in report.ts.
import { Modal, Notice, type App } from 'obsidian';
import { errorText } from '../core/text.ts';
import type CofferPlugin from './main.ts';
import { REPORT_INTRO } from './report.ts';
import { button, buttonRow } from './ui.ts';

const ISSUES = 'https://github.com/chauduyphanvu/obsidian-coffer/issues';

export class ReportModal extends Modal {
  private plugin: CofferPlugin;
  private text = '';

  constructor(app: App, plugin: CofferPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal');
    this.setTitle('Copy a report for a bug report');
    const c = this.contentEl;
    c.createEl('p', { cls: 'coffer-intro', text: REPORT_INTRO });
    // Reachable by keyboard, to scroll it.
    const shown = c.createEl('pre', { cls: 'coffer-report', text: 'Putting it together…', attr: { tabindex: '0' } });
    const row = buttonRow(c);
    row.createEl('a', { text: 'Where to report a problem', href: ISSUES, attr: { target: '_blank', rel: 'noopener' } });
    const copy = button(row, 'Copy', () => this.copy(), 'cta').setDisabled(true);
    void this.fill((text) => {
      this.text = text;
      shown.setText(text);
      copy.setDisabled(false);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }

  /** What this device knows by itself first, then with what only storage can tell. */
  private async fill(show: (text: string) => void): Promise<void> {
    show(await this.plugin.bugReport());
    const others = await this.plugin.otherDevices();
    if (others !== undefined) show(await this.plugin.bugReport(others));
  }

  private async copy(): Promise<void> {
    try {
      await activeWindow.navigator.clipboard.writeText(this.text);
      new Notice('Report copied.');
    } catch (e) {
      new Notice(`Could not copy the report: ${errorText(e)}. Select it and copy it by hand.`, 8000);
    }
  }
}
