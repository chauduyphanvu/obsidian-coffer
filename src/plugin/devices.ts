// The Devices block of the settings screen: who else syncs this vault, and whether they keep up.
import { Modal, Notice, type App } from 'obsidian';
import { agoText, forgetDevice, listDevices, statusText, statusTone, type DeviceStatus } from '../core/devices.ts';
import type { RepoView } from '../core/engine.ts';
import { errorText } from '../core/text.ts';
import type CofferPlugin from './main.ts';
import { button, buttonRow, keepPlace, message } from './ui.ts';

/** Fills `box` with the device list in the background, so the rest of the screen is not held up. */
export function renderDevices(box: HTMLElement, plugin: CofferPlugin): void {
  box.addClass('coffer-devices');
  void load(box, plugin);
}

async function load(box: HTMLElement, plugin: CofferPlugin): Promise<void> {
  keepPlace(box, () => box.empty());
  const note = (text: string) => message(box, text, 'coffer-hint');
  if (!plugin.configured()) {
    note('Set up sync to see the devices that share this vault.');
    return;
  }
  note('Loading devices…');
  try {
    const view = await plugin.getEngine().view();
    const devices = await listDevices(view);
    // Names for the lines devices are on: asked only when one of them is on a branch.
    const lines = devices.some((d) => d.line) ? await plugin.getEngine().branches().then((l) => l.branches, () => []) : [];
    const on = (d: DeviceStatus) => (d.line ? `On “${lines.find((b) => b.id === d.line)?.name ?? 'a branch'}”` : devices.some((x) => x.line) ? 'On the main line' : '');
    const receivesOnly = view.cfg.readOnly;
    // This device's record is written at most every 30 minutes; when it last synced is known here exactly.
    const seen = (d: DeviceStatus) => (d.isSelf ? { ...d, lastSeen: Math.max(d.lastSeen, plugin.settings.lastSuccess) } : d);
    const linked = new Set(plugin.linkedDevices());
    keepPlace(box, () => {
      box.empty();
      if (receivesOnly) note('This device only receives changes, so it does not report here, and it cannot forget a device.');
      if (!devices.length) note('No device has reported yet. Each one appears after its next sync.');
      for (const d of devices) row(box, seen(d), view, linked.has(d.name), on(d), receivesOnly ? undefined : () => confirmForget(plugin, box, view, d.name));
    });
  } catch (e) {
    box.empty();
    note(`Could not load the devices: ${errorText(e)}`);
  }
}

function row(box: HTMLElement, d: DeviceStatus, view: RepoView, linked: boolean, line: string, forget?: () => void): void {
  const el = box.createDiv({ cls: `coffer-device is-${statusTone(d)}` });
  const text = el.createDiv({ cls: 'coffer-device-text' });
  const name = text.createDiv({ cls: 'coffer-device-name', text: d.name });
  if (d.isSelf) name.createSpan({ cls: 'coffer-device-tag', text: 'This device' });
  if (linked) name.createSpan({ cls: 'coffer-device-tag', text: 'Linked now' });
  if (line) name.createSpan({ cls: 'coffer-device-tag', text: line });
  const about = [d.platform, d.version && `v${d.version}`].filter(Boolean).join(' · ');
  if (about) text.createDiv({ cls: 'coffer-device-meta', text: about });
  text.createDiv({ cls: 'coffer-device-meta', text: `Last synced ${agoText(view.now - d.lastSeen)}` });
  const status = text.createDiv({ cls: 'coffer-device-status' });
  status.createSpan({ cls: 'coffer-device-dot' });
  status.createSpan({ text: statusText(d, view.now, true) });
  if (forget && !d.isSelf) button(el, 'Forget', forget).buttonEl.setAttribute('aria-label', `Forget ${d.name}`);
}

function confirmForget(plugin: CofferPlugin, box: HTMLElement, view: RepoView, name: string): void {
  new ForgetModal(plugin.app, name, async () => {
    try {
      await forgetDevice(view, name);
      new Notice(`Forgot ${name}.`);
    } catch (e) {
      new Notice(`Could not forget ${name}: ${errorText(e)}`, 8000);
    }
    await load(box, plugin);
  }).open();
}

class ForgetModal extends Modal {
  private name: string;
  private confirmed: () => Promise<void>;

  constructor(app: App, name: string, confirmed: () => Promise<void>) {
    super(app);
    this.name = name;
    this.confirmed = confirmed;
  }

  onOpen(): void {
    const c = this.contentEl;
    this.modalEl.addClass('coffer-modal');
    this.setTitle(`Forget ${this.name}?`);
    c.createEl('p', {
      cls: 'coffer-intro',
      text: 'It leaves this list. Use this for a device you no longer sync; if it syncs again it shows up again. Nothing in your vault changes.',
    });
    const row = buttonRow(c);
    button(row, 'Cancel', () => this.close());
    button(row, 'Forget', () => {
      this.close();
      return this.confirmed();
    }, 'warning');
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
