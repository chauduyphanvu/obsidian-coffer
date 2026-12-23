import { Modal, Notice, PluginSettingTab, TFile, type App, type ButtonComponent, type Setting, type SettingDefinitionItem, type SettingGroupItem } from 'obsidian';
import { keepsUpText, listDevices, withCommits, type DeviceStatus } from '../core/devices.ts';
import { PassphraseUnknownError } from '../core/engine.ts';
import { conflictOriginal } from '../core/paths.ts';
import { errorText } from '../core/text.ts';
import { recentArrivals } from './activity.ts';
import { chooseDeferred } from './deferred.ts';
import type CofferPlugin from './main.ts';
import { lookup } from './obsidianfs.ts';
import { resolveConflict } from './resolve.ts';
import { describeStorage, hasStorageAddress, labelOf, parseNumberSetting, passphraseProblem, siteAtVaultStorage, type Share } from './settings.ts';
import { WhatsSharedModal } from './byproperty-ui.ts';
import { PhoneCodeModal, SetupModal } from './setup.ts';
import { BranchesModal, switchToMain } from './branches.ts';
import { deletedBy, folderCounts, type Deletes } from './deletes.ts';
import { GetBackModal } from './getback-ui.ts';
import { guideAddress } from './guides.ts';
import { newPassphraseBox } from './joining.ts';
import { renderDevices } from './devices.ts';
import { RemoveUnverifiedModal } from './people.ts';
import { confirmStopSharing, downloadAgain, renderShares } from './sharing.ts';
import { SendSuggestionModal } from './inbox.ts';
import { sentNote } from './suggestions.ts';
import { isConflictProblem, isUnsentProblem, leftInStorage, passphraseFailure, publishedText, quietText, startAgainTexts, type Problem } from './status.ts';
import { RepairModal } from './timemachine.ts';
import { stunProblem } from './live.ts';
import { boxError, button, buttonRow, drawRows, field, guideLink, keepPlace, message, openLink, passphraseFields, rowOf, statusLine, type Box } from './ui.ts';

type SecretKey = 'accessKeySecret' | 'secretKeySecret' | 'passphraseSecret' | 'webdavPasswordSecret';
type TextKey = 'endpoint' | 'region' | 'bucket' | 'prefix' | 'deviceName' | 'webdavUrl' | 'webdavUser' | 'liveStun';
type NumberKey = 'intervalMinutes' | 'changeDelaySeconds' | 'pollSeconds' | 'autoCleanDays' | 'retentionDays' | 'maxFileSizeMB' | 'deferAboveMB' | 'viewDays' | 'concurrency';
type ToggleKey = 'pathStyle' | 'syncOnStart' | 'syncConfigDir' | 'compression' | 'readOnly' | 'liveLink';
type SiteTextKey = 'endpoint' | 'region' | 'bucket' | 'prefix' | 'webdavUrl' | 'webdavUser' | 'title' | 'home' | 'url';
type SiteSecretKey = 'accessKeySecret' | 'secretKeySecret' | 'webdavPasswordSecret';

const TRIMMED = new Set<string>(['endpoint', 'region', 'bucket', 'prefix', 'deviceName', 'webdavUrl', 'webdavUser', 'liveStun']);

export class SettingsTab extends PluginSettingTab {
  private plugin: CofferPlugin;
  private stunCheck?: number;

  constructor(app: App, plugin: CofferPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    Object.assign(this.plugin.settings, { [key]: typeof value === 'string' && TRIMMED.has(key) ? value.trim() : value });
    await this.plugin.saveSettings();
    if (key === 'storageType') this.refreshDomState();
    if (key === 'liveStun') {
      // Said once typing has stopped: half an address is not a wrong one.
      window.clearTimeout(this.stunCheck);
      this.stunCheck = window.setTimeout(() => {
        const problem = stunProblem(this.plugin.settings.liveStun);
        if (problem) new Notice(`${problem} Until it is one, links form on the same network only.`, 10_000);
      }, 2500);
    }
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const plugin = this.plugin;
    const s = plugin.settings;
    const webdav = () => s.storageType === 'webdav';
    const s3 = () => s.storageType !== 'webdav';

    const text = (name: string, desc: string, key: TextKey, placeholder = '', visible?: () => boolean): SettingGroupItem => ({
      name,
      desc,
      visible,
      control: { type: 'text', key, placeholder },
    });
    const toggle = (name: string, desc: string, key: ToggleKey, visible?: () => boolean): SettingGroupItem => ({ name, desc, visible, control: { type: 'toggle', key } });
    // A plain password box: typing replaces the stored secret; the value itself is never shown.
    const secret = (name: string, desc: string, key: SecretKey, id: string, visible?: () => boolean): SettingGroupItem => ({
      name,
      desc,
      visible,
      render: (setting) => {
        setting.addText((t) => {
          t.inputEl.type = 'password';
          t.inputEl.setAttrs({ autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' });
          t.setPlaceholder(plugin.secret(s[key]) ? 'Saved on this device' : 'Not set');
          t.onChange((v) => v && void plugin.setSecret(key, id, v));
        });
      },
    });
    // Not Obsidian's number control, which stores 0 when the box is cleared: here a cleared or invalid entry changes nothing.
    const number = (name: string, desc: string, key: NumberKey, min: number, aliases?: string[]): SettingGroupItem => ({
      name,
      desc,
      aliases,
      render: (setting) => {
        setting.addText((t) => {
          t.inputEl.type = 'number';
          t.inputEl.inputMode = 'numeric';
          t.setValue(String(s[key])).onChange((v) => {
            const n = parseNumberSetting(v, min);
            if (n === null) return;
            s[key] = n;
            void plugin.saveSettings();
            this.refreshDomState();
          });
        });
      },
    });
    const action = (name: string, desc: string, label: string, run: () => unknown, disabled?: () => boolean): SettingGroupItem => ({
      name,
      desc,
      render: (setting) => {
        let button!: ButtonComponent;
        setting.addButton((b) => (button = b.setButtonText(label).setDisabled(disabled?.() ?? false).onClick(() => void run())));
        // What disables it can change while this page is open, as with the toggle on it.
        if (disabled) return plugin.onChange(() => void button.setDisabled(disabled()));
      },
    });

    // The website's settings are one object of their own, so these read and write it rather than going through `setControlValue`.
    const site = () => plugin.settings.site;
    const siteWebdav = () => site().storageType === 'webdav';
    const siteS3 = () => !siteWebdav();
    const siteText = (name: string, desc: string, key: SiteTextKey, placeholder = '', visible?: () => boolean, aliases: string[] = []): SettingGroupItem => ({
      name,
      desc,
      visible,
      aliases: ['website', 'publish', ...aliases],
      render: (setting) => {
        setting.addText((t) => {
          t.inputEl.setAttrs({ autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
          t.setPlaceholder(placeholder)
            .setValue(site()[key])
            .onChange((v) => {
              site()[key] = v.trim();
              void plugin.saveSettings();
              // The warning about the location follows what is typed.
              this.refreshDomState();
            });
        });
      },
    });
    const siteToggle = (name: string, desc: string, key: 'pathStyle' | 'whole', visible?: () => boolean): SettingGroupItem => ({
      name,
      desc,
      visible,
      aliases: ['website', 'publish'],
      render: (setting) => {
        setting.addToggle((t) =>
          t.setValue(site()[key]).onChange((v) => {
            site()[key] = v;
            void plugin.saveSettings();
          }),
        );
      },
    });
    const siteSecret = (name: string, key: SiteSecretKey, id: string, visible?: () => boolean): SettingGroupItem => ({
      name,
      visible,
      aliases: ['website', 'publish'],
      render: (setting) => {
        setting.addText((t) => {
          t.inputEl.type = 'password';
          t.inputEl.setAttrs({ autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' });
          t.setPlaceholder(plugin.secret(site()[key]) ? 'Saved on this device' : 'Not set');
          t.onChange((v) => v && void plugin.setSiteSecret(key, id, v));
        });
      },
    });

    return [
      { name: 'Sync status', searchable: false, render: (setting) => this.renderCard(setting) },
      {
        ...action('Guides', 'Short answers to “how do I…”, and pages on storage, history, branches and shared folders. They open in your browser.', 'Open the guides', () =>
          window.open(guideAddress('all'), '_blank'),
        ),
        aliases: ['help', 'documentation', 'recipes', 'website'],
      },
      {
        name: 'Add another device',
        desc: 'Install Coffer there, choose "I already sync another device", and paste this link. It is encrypted with your passphrase.',
        aliases: ['setup link', 'new device', 'phone', 'QR code'],
        visible: () => plugin.configured(),
        render: (setting) => {
          setting.settingEl.addClass('coffer-add-device');
          // Made before the tap: making it takes a moment, and a phone only lets the tap itself write to the clipboard.
          const link = plugin.setupLink();
          setting.addButton((b) => {
            const ready = () => void b.setButtonText('Copy setup link').setDisabled(false);
            b.setButtonText('Preparing…').setDisabled(true).onClick(async () => {
              try {
                // Settings can be their own window, and only the focused window may write to the clipboard.
                await activeWindow.navigator.clipboard.writeText(await link);
                new Notice('Setup link copied.');
              } catch (e) {
                new Notice(`Could not copy the setup link: ${errorText(e)}`, 8000);
              }
            });
            link.then(ready, ready);
          });
          setting.addButton((b) => {
            const ready = () => void b.setDisabled(false);
            b.setButtonText('Show a code for your phone').setDisabled(true).onClick(async () => {
              try {
                new PhoneCodeModal(this.app, await link).open();
              } catch (e) {
                new Notice(`Could not make the code: ${errorText(e)}`, 8000);
              }
            });
            link.then(ready, ready);
          });
        },
      },
      {
        type: 'group',
        heading: 'Devices',
        items: [
          { name: 'Devices', aliases: ['forget a device'], render: (setting) => renderDevices(block(setting), plugin) },
          action('Branches', 'A second line of the vault’s history: try a change on some devices, then merge it back or drop it.', 'Branches…', () => new BranchesModal(this.app, plugin).open(), () => !plugin.configured()),
        ],
      },
      {
        type: 'group',
        heading: 'Shared folders',
        visible: () => plugin.configured(),
        items: [
          {
            name: 'Shared folders',
            aliases: ['share a folder', 'invite link'],
            render: (setting) => plugin.onChange(renderShares(block(setting), plugin)),
          },
        ],
      },
      {
        type: 'group',
        items: [
          {
            type: 'page',
            name: 'Storage and passphrase',
            displayValue: () => (hasStorageAddress(s) ? describeStorage(s) : 'Not set up'),
            items: [
              {
                name: 'Storage type',
                aliases: ['S3', 'WebDAV', 'bucket'],
                control: { type: 'dropdown', key: 'storageType', options: { s3: 'S3-compatible bucket', webdav: 'WebDAV folder' } },
              },
              text('Folder address', 'Created if missing.', 'webdavUrl', 'https://cloud.example.com/remote.php/dav/files/me/obsidian', webdav),
              text('User name', '', 'webdavUser', '', webdav),
              secret('Password', '', 'webdavPasswordSecret', 'coffer-webdav-password', webdav),
              text('Endpoint', '', 'endpoint', 'https://<account>.r2.cloudflarestorage.com', s3),
              text('Region', '"auto" for Cloudflare R2.', 'region', 'auto', s3),
              text('Bucket', '', 'bucket', '', s3),
              text('Folder in bucket', 'Every device syncing this vault must use the same folder.', 'prefix', '', s3),
              secret('Access key ID', '', 'accessKeySecret', 'coffer-access-key', s3),
              secret('Secret access key', '', 'secretKeySecret', 'coffer-secret-key', s3),
              toggle('Path-style addresses', 'On for R2, B2, MinIO and most others; off for Amazon S3.', 'pathStyle', s3),
              secret('Passphrase', 'The one every device uses. Typing here only changes it on this device.', 'passphraseSecret', 'coffer-passphrase'),
              {
                ...toggle(
                  'Only receive changes',
                  'This device never writes to storage, so keys that may only read are enough. What you change or add here stays here and is listed as not sent. A file you delete comes back from storage. If storage changes a file you changed, the two are merged here, or kept side by side.',
                  'readOnly',
                ),
                aliases: ['read-only'],
              },
              action('Check the connection', 'Writes, reads and deletes a small test object.', 'Check', () => plugin.checkStorage()),
              action(
                'Change the passphrase on all devices',
                'Nothing is re-uploaded. Other devices ask for the new one.',
                'Change',
                () => new PassphraseModal(this.app, plugin).open(),
                () => !plugin.configured() || s.readOnly,
              ),
              action('Set up again', 'Walks through connecting storage, or joining with a setup link.', 'Start', () => new SetupModal(this.app, plugin, 'start').open()),
            ],
          },
          {
            type: 'page',
            name: 'When to sync',
            displayValue: () => (s.intervalMinutes ? `on changes, every ${s.intervalMinutes} min` : 'on changes'),
            items: [
              toggle('When Obsidian starts', '', 'syncOnStart'),
              number('After an edit (seconds)', 'Waits this long after the last edit.', 'changeDelaySeconds', 2, ['delay']),
              number('Every (minutes)', '0 turns the timer off.', 'intervalMinutes', 0, ['interval', 'timer']),
              number(
                'Look for other devices\' changes every (seconds)',
                'Only while Obsidian is on screen, six times as often (no faster than every 5 seconds) for two minutes after you switch to it or changes arrive, and half as often after ten minutes without either; 0 turns it off.',
                'pollSeconds',
                0,
                ['poll'],
              ),
              toggle(
                'Live link between your devices',
                'Your devices connect to each other directly, and one syncs the moment another has, instead of at its next look. A link forms after one device receives a change from the other, while Obsidian is open on both and they are on the same network. Files still go through your storage, encrypted. While linked, an edit is sent 2 seconds after the last one. Turn it on on each device.',
                'liveLink',
              ),
              text(
                'Link across networks through (optional)',
                'The address of a STUN server, such as stun.example.com:3478. It tells each device its public address, so two devices on different networks can connect; it sees their network addresses and nothing else. Empty: links form on the same network only, and no one else is asked anything.',
                'liveStun',
                '',
                () => s.liveLink,
              ),
            ],
          },
          {
            type: 'page',
            name: 'What to sync',
            displayValue: () => `files up to ${s.maxFileSizeMB || 'any'} MB`,
            items: [
              toggle(
                'Settings, themes and plugins',
                `The ${this.app.vault.configDir} folder, except the workspace layout. Settings changed on two devices are combined; where both changed the same one, the device that synced first wins.`,
                'syncConfigDir',
              ),
              number('Largest file (MB)', 'Larger files stay on this device and are listed as problems. 0 means no limit.', 'maxFileSizeMB', 0, ['size limit']),
              number(
                'Download only when asked: files larger than (MB)',
                'Larger files stay in storage and take no room here until you choose them from the list below. 0 downloads every file. Files this device already has keep syncing.',
                'deferAboveMB',
                0,
                ['attachments', 'large files', 'defer'],
              ),
              {
                name: 'Files left in storage',
                desc: 'Choosing one downloads it and opens it.',
                aliases: ['download', 'attachments'],
                visible: () => s.deferAboveMB > 0,
                render: (setting) => {
                  setting.addButton((b) => b.setButtonText('Choose…').onClick(() => void chooseDeferred(plugin)));
                  const draw = () => void setting.setName(leftInStorage(plugin.deferredCounts()));
                  draw();
                  return plugin.onChange(draw);
                },
              },
              {
                ...number(
                  'Keep large files while in use (days)',
                  'A file over the size above is downloaded by itself while it is in use, and removed from this device afterwards; it stays in storage and on your other devices. ' +
                    'In use means: changed or opened in this many days, or linked from a note changed in this many days. Opening a note gets its files. ' +
                    '0 turns this off: large files come only when you choose them, and stay.',
                  'viewDays',
                  0,
                  ['attachments', 'large files', 'space', 'offload'],
                ),
                visible: () => s.deferAboveMB > 0,
              },
              {
                name: 'Always keep on this device',
                desc: 'Folders whose large files are never removed from this device, one per line.',
                aliases: ['pin', 'attachments', 'large files'],
                visible: () => s.deferAboveMB > 0 && s.viewDays > 0,
                control: { type: 'textarea', key: 'viewPins', placeholder: 'Projects/Current\nReference' },
              },
              {
                name: 'Leave out',
                desc:
                  'One pattern per line. * matches within a folder, ** across folders, a trailing / a whole folder. ' +
                  'Files and folders whose name starts with a dot, which Obsidian does not show, are always left out on this device; the settings folder has its own switch above.',
                aliases: ['exclude', 'ignore'],
                control: { type: 'textarea', key: 'exclude', placeholder: 'Private/\n*.tmp' },
              },
            ],
          },
          {
            type: 'page',
            name: 'Conflicts and history',
            displayValue: () => `versions kept ${s.retentionDays} days`,
            items: [
              {
                ...action(
                  'Get something back',
                  'Deleted text, a deleted file, a change that went wrong, or a folder as it was: say what happened, and Coffer opens what helps.',
                  'Choose…',
                  () => new GetBackModal(this.app, plugin, () => (this.app as unknown as { setting: { close(): void } }).setting.close()).open(),
                  () => !plugin.configured(),
                ),
                aliases: ['restore', 'undo', 'deleted', 'recover', 'version history'],
              },
              {
                name: 'A note edited on two devices',
                desc: 'Overlapping edits and non-text files always keep both versions.',
                aliases: ['conflict', 'merge'],
                control: { type: 'dropdown', key: 'conflictStrategy', options: { merge: 'Merge the edits', copy: 'Keep both versions' } },
              },
              number('Keep old versions (days)', 'Any synced version can be restored for this long.', 'retentionDays', 1, ['retention', 'version history']),
              number('Remove expired versions every (days)', '0 leaves it to the command.', 'autoCleanDays', 0, ['cleanup']),
            ],
          },
          {
            type: 'page',
            name: 'Website',
            displayValue: () => (plugin.siteConfigured() ? 'Set up' : 'Not set up'),
            items: [
              {
                name: 'Publish notes as a website',
                desc:
                  'Notes whose properties say publish: true become web pages, with the pictures and files they show, and are uploaded to the place below. They are not encrypted: anyone with the address can read them. ' +
                  'Use a bucket or folder of its own, never the one this vault syncs to. If you use Obsidian Publish, the notes it publishes carry the same property and will be published here too.',
                aliases: ['publish', 'static site', 'website', 'web page'],
              },
              {
                name: 'Storage type',
                aliases: ['website', 'publish', 'S3', 'WebDAV', 'bucket'],
                render: (setting) => {
                  setting.addDropdown((d) =>
                    d
                      .addOptions({ s3: 'S3-compatible', webdav: 'WebDAV' })
                      .setValue(site().storageType)
                      .onChange((v) => {
                        site().storageType = v === 'webdav' ? 'webdav' : 's3';
                        void plugin.saveSettings();
                        this.refreshDomState();
                      }),
                  );
                },
              },
              siteText('Endpoint', '', 'endpoint', 'https://<account>.r2.cloudflarestorage.com', siteS3),
              siteText('Region', '"auto" for Cloudflare R2.', 'region', 'auto', siteS3),
              siteText('Bucket', '', 'bucket', '', siteS3),
              siteText('Folder in the bucket', 'Can be empty, for the top of the bucket.', 'prefix', '', siteS3),
              siteToggle('Path-style addresses', 'On for R2, B2, MinIO and most others; off for Amazon S3.', 'pathStyle', siteS3),
              siteSecret('Access key', 'accessKeySecret', 'coffer-access-key', siteS3),
              siteSecret('Secret key', 'secretKeySecret', 'coffer-secret-key', siteS3),
              siteText('Address', 'Created if missing.', 'webdavUrl', 'https://cloud.example.com/remote.php/dav/files/me/website', siteWebdav),
              siteText('User name', '', 'webdavUser', '', siteWebdav),
              siteSecret('Password', 'webdavPasswordSecret', 'coffer-webdav-password', siteWebdav),
              {
                name: 'This is where the vault or a shared folder is stored, or a folder that holds it or is inside it.',
                desc: 'Choose another bucket or folder for the website.',
                searchable: false,
                visible: () => siteAtVaultStorage(site(), plugin.settings),
                render: (setting) => setting.settingEl.addClass('coffer-publish-warning'),
              },
              siteToggle(
                'Publish the whole vault',
                'Every note becomes a page, and new notes join at the next publish, without marking each one. A note whose properties say publish: false stays off. Turned off, only notes that say publish: true are published.',
                'whole',
              ),
              {
                name: 'Keep off the website',
                desc: 'Folders and files that are never published, one a line, written like the files left out of sync: Private/ for a folder, *.draft.md for a kind of file.',
                aliases: ['website', 'publish', 'exclude', 'private'],
                render: (setting) => {
                  setting.addTextArea((t) => {
                    t.setPlaceholder('Private/\nTemplates/').setValue(site().except).onChange((v) => {
                      site().except = v;
                      void plugin.saveSettings();
                    });
                  });
                },
              },
              siteText('Website title', 'Shown at the top of every page.', 'title', 'Notes', undefined, ['name']),
              siteText(
                'Front page',
                'The note shown first, as its path in the vault, for example Home.md. Leave empty for a list of the pages.',
                'home',
                '',
                undefined,
                ['home page', 'index'],
              ),
              siteText(
                'Public address',
                'Where people open the website, for example https://notes.example.com. Only used for the link Coffer shows after publishing.',
                'url',
                'https://notes.example.com',
                undefined,
                ['url', 'link'],
              ),
              {
                name: 'Publish',
                aliases: ['website', 'publish', 'upload'],
                render: (setting) => {
                  let publish!: ButtonComponent;
                  const draw = () => {
                    setting.setDesc(publishedText(site(), plugin.publishing, Date.now()));
                    publish.setDisabled(!plugin.siteConfigured() || siteAtVaultStorage(site(), plugin.settings));
                  };
                  setting.addButton((b) => (publish = b.setButtonText('Publish…').onClick(() => void import('./publish-ui.ts').then(({ PublishModal }) => new PublishModal(this.app, plugin).open()))));
                  draw();
                  // Keys typed on this page, and a publish finishing, change both.
                  return plugin.onChange(draw);
                },
              },
            ],
          },
          {
            type: 'page',
            name: 'Advanced',
            items: [
              text('Device name', 'Shown in version history and conflict copies.', 'deviceName'),
              number('Parallel transfers', '', 'concurrency', 1, ['concurrency']),
              toggle('Compress text before encrypting', '', 'compression'),
            ],
          },
        ],
      },
    ];
  }

  /** The status card at the top: what sync is doing, and the buttons that matter right now. */
  private renderCard(setting: Setting): () => void {
    const plugin = this.plugin;
    const card = block(setting);
    card.addClass('coffer-card');
    let line: HTMLElement;
    const draw = () => {
      card.empty();
      const configured = plugin.configured();
      const { text, tone } = plugin.statusLine();
      line = statusLine(card, text, tone);
      if (configured) card.createDiv({ cls: 'coffer-sub', text: describeStorage(plugin.settings) });
      if (!configured) {
        card.createEl('p', {
          cls: 'coffer-intro',
          text: 'Sync this vault across your devices through storage you own. Files are encrypted on this device before they leave it.',
        });
        const setup = buttonRow(card);
        button(setup, 'This is my first device', () => new SetupModal(this.app, plugin, 'new').open(), 'cta');
        button(setup, 'I already sync another device', () => new SetupModal(this.app, plugin, 'join').open());
        return;
      }
      const row = buttonRow(card);
      button(row, plugin.running ? 'Syncing…' : 'Sync now', () => plugin.sync(true), 'cta', 'sync').setDisabled(plugin.running);
      const problems = plugin.problems();
      if (problems.length) {
        const critical = problems.some((p) => p.severity === 'critical');
        button(row, critical ? (problems.length === 1 ? 'See the problem' : `See ${problems.length} problems`) : 'Review', () => plugin.openStatus(), critical ? 'warning' : 'plain', 'problems');
      }
    };
    draw();
    return plugin.onChange((lineOnly) => {
      if (lineOnly) return updateLine(line, plugin);
      keepPlace(card, draw);
      // Finishing setup while this tab is open shows the parts that need a configured vault.
      this.refreshDomState();
    });
  }
}

/** A settings row emptied to hold one of Coffer's own blocks, laid out as a block rather than a name and a control. */
function block(setting: Setting): HTMLElement {
  setting.settingEl.empty();
  setting.settingEl.addClass('coffer-block');
  return setting.settingEl;
}

/** Brings `line`, made by `statusLine`, up to date in place. */
function updateLine(line: HTMLElement, plugin: CofferPlugin): void {
  const { text, tone } = plugin.statusLine();
  line.setText(text);
  if (line.parentElement) line.parentElement.className = `coffer-status-line is-${tone}`;
}

/** Every open problem with what can be done about it, or "all good". */
export class ProblemsModal extends Modal {
  private plugin: CofferPlugin;
  private unsubscribe?: () => void;
  private line!: HTMLElement;
  private quiet?: HTMLElement;
  /** The lists of files to delete that are unfolded, which they stay when the problems are drawn again. */
  private unfolded = new Set<string>();
  private devicesEl?: HTMLElement;
  private devices?: { others: DeviceStatus[]; line?: string };
  /** The vault's newest commit when the devices were last asked for. */
  private devicesAt?: number;
  private loading = false;

  constructor(app: App, plugin: CofferPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal');
    this.unsubscribe = this.plugin.onChange((lineOnly) => {
      if (lineOnly) return this.retell();
      this.render();
      void this.loadDevices();
    });
    this.render();
    void this.loadDevices();
  }

  private quietLine(): string {
    const { plugin } = this;
    return quietText(plugin.offline(), plugin.waiting(), plugin.settings.syncConfigDir);
  }

  private retell(): void {
    updateLine(this.line, this.plugin);
    this.quiet?.setText(this.quietLine());
  }

  onClose(): void {
    this.unsubscribe?.();
    this.contentEl.empty();
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    const plugin = this.plugin;
    c.empty();
    const problems = plugin.problems();
    this.setTitle(problems.some((p) => p.severity === 'critical') ? 'Sync needs your attention' : 'Sync');
    const { text, tone } = plugin.statusLine();
    this.line = statusLine(c, text, tone);
    if (!plugin.configured()) {
      button(buttonRow(c), 'Set up sync', () => {
        this.close();
        new SetupModal(this.app, plugin, 'start').open();
      }, 'cta');
      this.report(c);
      return;
    }
    this.quiet = !problems.length && !plugin.running ? c.createEl('p', { cls: 'coffer-intro', text: this.quietLine() }) : undefined;
    for (const p of problems) this.problem(c, p);
    if (!problems.length) {
      this.recent(c);
      this.devicesEl = c.createDiv();
      this.drawDevices();
    }
    button(buttonRow(c), plugin.running ? 'Syncing…' : 'Sync now', () => plugin.sync(true), problems.length ? 'plain' : 'cta', 'sync').setDisabled(plugin.running);
    this.report(c);
  }

  private report(parent: HTMLElement): void {
    const row = buttonRow(parent);
    row.addClass('coffer-report-row');
    button(row, 'Copy a report…', () => this.plugin.openReport());
  }

  /** What came in lately from the vault's other devices, each name a link to its note. */
  private recent(parent: HTMLElement): void {
    const { plugin } = this;
    const rows = recentArrivals(plugin.recent.arrivals, {
      device: plugin.settings.deviceName,
      configDir: this.app.vault.configDir,
      here: (path) => lookup(this.app, path) instanceof TFile,
      now: Date.now(),
    });
    for (const pieces of rows) {
      const row = parent.createDiv({ cls: 'coffer-recent' });
      for (const piece of pieces) {
        if (typeof piece === 'string') row.appendText(piece);
        else openLink(row, this.app, piece.name, piece.path, () => this.close());
      }
    }
  }

  private drawDevices(): void {
    const { devicesEl, devices } = this;
    if (!devicesEl || !devices) return;
    devicesEl.empty();
    for (const d of devices.others) message(devicesEl, keepsUpText(d, Date.now(), devices.line), 'coffer-hint');
  }

  /**
   * Asks storage how far the vault's other devices are, now that the window is up, and again once a sync moved the
   * vault on. Out of reach, it says nothing: the status line does.
   */
  private async loadDevices(): Promise<void> {
    const { plugin } = this;
    if (this.loading || plugin.running || !plugin.configured() || plugin.offline() || plugin.problems().length) return;
    const engine = plugin.getEngine();
    // Before the first sync, asking would open storage, which starts a vault where there is none.
    if (!engine.position() || engine.position() === this.devicesAt) return;
    this.loading = true;
    try {
      const view = await engine.view();
      const seq = (this.devicesAt = view.st.lastSeq);
      const line = view.st.line?.id;
      const others = (await listDevices(view)).filter((d) => !d.isSelf);
      const { recent } = plugin;
      this.devices = { others: recent.line === (line ?? '') ? withCommits(others, recent.arrivals, seq, line) : others, line };
      this.drawDevices();
    } catch {
      this.devicesAt ??= engine.position();
    } finally {
      this.loading = false;
    }
  }

  private problem(parent: HTMLElement, p: Problem): void {
    const plugin = this.plugin;
    // Its actions act on the shared folder it is about, or on the vault.
    const share = p.share ? plugin.settings.shares.find((s) => s.id === p.share) : undefined;
    if (p.share && !share) return;
    const card = parent.createDiv({ cls: `coffer-problem is-${p.severity}` });
    rowOf(card, `${p.share ?? ''} ${p.id}`);
    card.createDiv({ cls: 'coffer-problem-title', text: p.title });
    card.createDiv({ cls: 'coffer-problem-detail', text: p.detail });
    if (p.guide) guideLink(card, 'What this means', p.guide);
    if (p.deletes) this.deletes(card, p, p.deletes, share);
    if (p.files?.length) {
      const list = card.createDiv({ cls: 'coffer-files' });
      const close = () => this.close();
      for (const path of p.files.slice(0, 20)) {
        const row = list.createDiv({ cls: 'coffer-file' });
        rowOf(row, path);
        row.createSpan({ text: path });
        if (isConflictProblem(p)) {
          openLink(row, this.app, 'Original', conflictOriginal(path), close);
          openLink(row, this.app, 'Copy', path, close);
          button(row, 'Resolve', () => resolveConflict(plugin, path), 'cta');
        } else openLink(row, this.app, 'Open', path, close);
      }
      if (p.files.length > 20) list.createDiv({ cls: 'coffer-hint', text: `…and ${p.files.length - 20} more` });
    }
    const row = buttonRow(card);
    switch (p.action) {
      case 'settings':
        button(row, 'Open settings', () => {
          this.close();
          const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
          setting.open();
          setting.openTabById(plugin.manifest.id);
        });
        break;
      case 'passphrase':
        button(row, 'Enter the passphrase', () => new EnterPassphraseModal(this.app, plugin, share).open(), 'cta');
        break;
      case 'resolve-deletes':
        // Notes shared by a property only send: keeping the files keeps them for the others, not here.
        button(row, share?.property ? `Keep them in “${share.property}”` : 'Keep all files', () => plugin.keepAllFiles(share), 'cta');
        button(row, share?.property ? `Delete them from “${share.property}” too` : 'Delete them everywhere', () => plugin.sync(true, share ? share.id : true), 'warning');
        break;
      case 'missing-folder':
        if (!share) break;
        button(row, 'Download it again', () => downloadAgain(plugin, share), 'cta');
        button(row, 'Stop sharing on this device', () => confirmStopSharing(plugin, share));
        break;
      case 'retry':
        button(row, 'Try again', () => plugin.sync(true));
        break;
      case 'accept-storage':
        button(row, 'Carry on from storage as it is…', () => new AcceptStorageModal(this.app, plugin, share).open(), 'warning');
        break;
      case 'start-again':
        button(row, 'Look again', () => plugin.sync(true), 'cta');
        if (!plugin.receivesOnly()) button(row, "Start again from this device's files…", () => new StartAgainModal(this.app, plugin).open(), 'warning');
        break;
      case 'switch-main':
        button(row, 'Switch to the main line', () => switchToMain(plugin), 'cta');
        button(row, 'Branches…', () => new BranchesModal(this.app, plugin).open());
        break;
      case 'remove-unverified':
        if (!share) break;
        button(row, 'Remove changes that were not signed by a member…', () => new RemoveUnverifiedModal(this.app, plugin, share).open(), 'warning');
        break;
      case 'stop-sharing':
        if (!share) break;
        button(row, 'Stop sharing on this device', () => confirmStopSharing(plugin, share));
        break;
      case 'whats-shared':
        if (!share) break;
        button(row, "What's shared", () => new WhatsSharedModal(this.app, plugin, share).open(), 'cta');
        break;
      case 'repair':
        if (plugin.receivesOnly(share)) break;
        button(row, 'Repair from this device', () => new RepairModal(this.app, plugin, share, false).open(), 'cta');
        break;
    }
    if (share && isUnsentProblem(p) && plugin.canSuggest(share)) {
      message(card, sentNote(share, plugin.unsentOf(share), plugin.standingOf(share)?.owner ?? ''), 'coffer-hint');
      // Below the note, which says what was sent before.
      card.appendChild(row);
      button(row, 'Send as a suggestion…', () => new SendSuggestionModal(this.app, plugin, share).open(), 'cta');
    }
  }

  /** Which files a paused sync would delete: how many in each folder, who deleted them, and every name to unfold. */
  private deletes(card: HTMLElement, p: Problem, { here, there }: Deletes, share?: Share): void {
    const part = (side: string, paths: string[], by: string) => {
      if (!paths.length) return;
      const box = card.createDiv({ cls: 'coffer-deletes' });
      if (here.length && there.length) box.createDiv({ cls: 'coffer-section-title', text: side });
      box.createDiv({ text: folderCounts(paths, share && !share.property ? share.folder : '') });
      message(box, by, 'coffer-hint');
      const id = `${p.share ?? ''} ${side}`;
      const details = box.createEl('details', { cls: 'coffer-plan' });
      details.createEl('summary', { text: paths.length === 1 ? 'Show the file' : `Show all ${paths.length.toLocaleString()} files` });
      const list = details.createDiv({ cls: 'coffer-files coffer-deletes-list' });
      const draw = () => {
        if (list.hasChildNodes()) return;
        drawRows(list, paths.length, (i) => {
          const row = list.createDiv({ cls: 'coffer-file' });
          rowOf(row, paths[i]);
          row.createSpan({ text: paths[i] });
          openLink(row, this.app, 'Open', paths[i], () => this.close());
        });
      };
      details.open = this.unfolded.has(id);
      if (details.open) draw();
      details.addEventListener('toggle', () => {
        if (details.open) this.unfolded.add(id);
        else this.unfolded.delete(id);
        if (details.open) draw();
      });
    };
    part('On this device', here.map((f) => f.path), deletedBy(here, Date.now()));
    part('In storage', there, 'No longer on this device.');
  }
}

/** After storage was found without the vault: what starting again from this device's files means, and a confirmation. */
class StartAgainModal extends Modal {
  private plugin: CofferPlugin;
  private busy = false;
  /** Its turn came, after any sync that was running: closing the window calls it off no more. */
  private begun = false;
  private closed = false;
  private error = '';

  constructor(app: App, plugin: CofferPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal');
    this.render();
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    this.setTitle("Start again from this device's files?");
    c.createEl('p', { cls: 'coffer-intro', text: 'Do this only when you know why your storage no longer holds this vault, and that it is not coming back.' });
    const what = c.createEl('ul', { cls: 'coffer-what' });
    for (const text of startAgainTexts(this.plugin.onlyInStorage())) what.createEl('li', { text });
    message(c, this.error);
    const row = buttonRow(c);
    button(row, 'Cancel', () => this.close()).setDisabled(this.begun);
    button(row, this.busy ? 'Starting again…' : 'Start again', () => this.startAgain(), 'warning', 'start again').setDisabled(this.busy);
  }

  private async startAgain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.render();
    try {
      await this.plugin.startAgain(() => this.begin());
      this.close();
    } catch (e) {
      this.busy = this.begun = false;
      this.error = `Could not start again: ${errorText(e)}`;
      this.render();
    }
  }

  private begin(): boolean {
    if (this.closed) return false;
    this.begun = true;
    this.render();
    return true;
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }
}

/** After the history in storage turned out not to be the one this device saw: what carrying on means, and a confirmation. */
class AcceptStorageModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  private busy = false;
  private error = '';

  constructor(app: App, plugin: CofferPlugin, share?: Share) {
    super(app);
    this.plugin = plugin;
    this.share = share;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal');
    this.render();
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    this.setTitle(this.share ? `Carry on with “${labelOf(this.share)}” from storage as it is?` : 'Carry on from storage as it is?');
    c.createEl('p', {
      cls: 'coffer-intro',
      text: 'What storage holds is not what this device last saw there: part of the sync history was taken back or replaced.',
    });
    const what = c.createEl('ul', { cls: 'coffer-what' });
    what.createEl('li', { text: 'That is expected right after storage was restored from a backup or an older copy on purpose. Then carry on.' });
    what.createEl('li', { text: 'If nobody did that, someone else may have changed what is stored. Cancel, leave sync stopped, and find out who can reach your storage.' });
    what.createEl('li', {
      text: this.share?.property
        ? 'Carrying on, storage is taken as it is now and your notes are sent again where they differ. Nothing is deleted, and nothing is written into your vault.'
        : "Carrying on, this device takes storage as it is now and syncs with it. Nothing is deleted. Where a file differs, both versions are kept: storage's under the name, this device's beside it with “(conflict …)” in its name. Settings are combined instead.",
    });
    message(c, this.error);
    const row = buttonRow(c);
    button(row, 'Cancel', () => this.close());
    button(row, this.busy ? 'Carrying on…' : 'Carry on from storage', () => this.accept(), 'warning', 'carry on').setDisabled(this.busy);
  }

  private async accept(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.render();
    try {
      await this.plugin.acceptStorage(this.share);
      this.close();
    } catch (e) {
      this.busy = false;
      this.error = `Could not carry on: ${errorText(e)}`;
      this.render();
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** After "wrong passphrase": the one this device should use, for the vault or for one shared folder. */
class EnterPassphraseModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  private value = '';
  private busy = false;
  private box!: Box;
  private saveButton!: ButtonComponent;

  constructor(app: App, plugin: CofferPlugin, share?: Share) {
    super(app);
    this.plugin = plugin;
    this.share = share;
  }

  onOpen(): void {
    const { contentEl: c, share } = this;
    this.modalEl.addClass('coffer-modal');
    this.setTitle(share ? `Passphrase of “${share.folder}”` : 'Enter the passphrase');
    c.createEl('p', {
      cls: 'coffer-intro',
      text: share
        ? 'Use the passphrase this shared folder was shared with. Whoever shared it can tell you.'
        : 'Use the passphrase your other devices use now. If it was changed elsewhere, that is the new one.',
    });
    const act = () => this.save();
    this.box = field(c, 'Passphrase', { password: true, onEnter: act }, (v) => (this.value = v));
    this.saveButton = button(buttonRow(c), 'Save and sync', act, 'cta', 'save');
  }

  private async save(): Promise<void> {
    const { plugin, share } = this;
    if (this.busy || !this.value) return;
    this.busy = true;
    boxError(this.box, '');
    keepPlace(this.contentEl, () => this.saveButton.setButtonText('Syncing…').setDisabled(true));
    let wrong = 'That is not it either.';
    try {
      await plugin.setSecret('passphraseSecret', 'coffer-passphrase', this.value, share);
      const out = await plugin.sync(true, false, true);
      if ((share ? out.shares?.get(share.id) : out)?.problem?.id !== 'passphrase') return this.close();
    } catch (e) {
      wrong = `Could not save and sync: ${errorText(e)}`;
    }
    this.busy = false;
    keepPlace(this.contentEl, () => {
      this.saveButton.setButtonText('Save and sync').setDisabled(false);
      boxError(this.box, wrong);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class PassphraseModal extends Modal {
  private plugin: CofferPlugin;

  constructor(app: App, plugin: CofferPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    const entry = { passphrase: '', repeat: '' };
    const c = this.contentEl;
    this.modalEl.addClass('coffer-modal');
    this.setTitle('Change the passphrase');
    c.createEl('p', { cls: 'coffer-intro', text: 'Nothing is re-uploaded. Each other device asks for the new passphrase once.' });
    let busy = false;
    const change = async () => {
      if (busy) return;
      const problem = passphraseProblem(entry.passphrase, entry.repeat);
      if (problem) return boxError(boxes[newPassphraseBox(entry.passphrase, entry.repeat, problem)!], problem);
      busy = true;
      keepPlace(c, () => changeButton.setButtonText('Changing…').setDisabled(true));
      try {
        await this.plugin.changePassphrase(entry.passphrase);
        this.close();
        new Notice('Passphrase changed. Enter the new one on your other devices.');
      } catch (e) {
        if (!(e instanceof PassphraseUnknownError)) {
          new Notice(passphraseFailure(e), 10_000);
          return;
        }
        this.close();
        new Notice(
          this.plugin.fragment(
            'The passphrase may have changed',
            'The connection failed before storage said whether it took the new one. This device finds out at its next sync and keeps whichever works. If your other devices ask for a passphrase, try the new one.',
          ),
          0,
        );
      } finally {
        busy = false;
        keepPlace(c, () => changeButton.setButtonText('Change passphrase').setDisabled(false));
      }
    };
    const boxes = passphraseFields(c, entry, { label: 'New passphrase', onEnter: change });
    const changeButton = button(buttonRow(c), 'Change passphrase', change, 'cta', 'change');
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
