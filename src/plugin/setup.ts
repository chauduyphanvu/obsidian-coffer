// Guided setup: connect storage and choose a passphrase on the first device, or join with a setup link.
import { Modal, Notice, type App, type ButtonComponent } from 'obsidian';
import { MIN_PASSPHRASE } from '../core/crypto.ts';
import type { SyncResult } from '../core/engine.ts';
import { Repo } from '../core/repo.ts';
import { errorText } from '../core/text.ts';
import type { RemoteStore } from '../core/types.ts';
import { checkStore } from '../stores/doctor.ts';
import { openRemote } from '../stores/open.ts';
import { storageGuide } from './guides.ts';
import { connectFailure, endNotice, inSyncText, linkFailure, linkFormProblem, lookFailure, newPassphraseBox, notSetUp, unfinishedBox, type SetupBox, type Wrong } from './joining.ts';
import type CofferPlugin from './main.ts';
import { ObsidianFS, obsidianHttp } from './obsidianfs.ts';
import { PROVIDERS, decodeSetupCode, folderFor, passphraseProblem, remoteSpec, secretName, setupCodeFrom, storageSettings, syncConfig, type Provider, type Settings, type Storage, type StorageForm } from './settings.ts';
import { joinQuestion, lookBeforeJoining, type JoinCount } from './shares.ts';
import { connectError } from './status.ts';
import { boxError, button, buttonRow, choice, field, guideLink, keepPlace, message, passphraseFields, qrImage, returnThrough, type Box } from './ui.ts';

type Step = 'start' | 'provider' | 'storage' | 'passphrase' | 'join' | 'look' | 'syncing' | 'done';

/** What setup stores, the same secrets a setup code fills in; `secretName` makes each name this vault's own. */
export const IDS = { access: 'coffer-access-key', secret: 'coffer-secret-key', password: 'coffer-webdav-password', passphrase: 'coffer-passphrase' };

/** The keys typed into the storage form. Kept apart from settings until they are stored as secrets. */
export interface Keys {
  access: string;
  secret: string;
  password: string;
}

/** The fields `provider` needs, filling in `f` and `k` as they are typed, for the vault's storage or a shared folder's. Returns their boxes, from the top. */
export function storageFields(c: HTMLElement, provider: Provider, f: StorageForm, k: Keys, forShare = false): Partial<Record<SetupBox, Box>> {
  const boxes: Partial<Record<SetupBox, Box>> = {};
  const set = (key: keyof StorageForm) => (v: string) => ((f as unknown as Record<string, string>)[key] = v);
  switch (provider) {
    case 'r2':
      boxes.location = field(c, 'Account ID', { value: f.location, placeholder: '0123456789abcdef0123456789abcdef', hint: "In Cloudflare's dashboard on the R2 page. The bucket's S3 API address works too." }, set('location'));
      break;
    case 'b2':
      boxes.location = field(c, 'Endpoint', { value: f.location, placeholder: 's3.us-west-004.backblazeb2.com', hint: "Shown on the bucket's page." }, set('location'));
      break;
    case 'aws':
      boxes.location = field(c, 'Region', { value: f.location, placeholder: 'us-east-1', hint: "Shown next to the bucket's name." }, set('location'));
      break;
    case 's3':
      boxes.location = field(c, 'Endpoint', { value: f.location, placeholder: 'https://s3.example.com' }, set('location'));
      boxes.region = field(c, 'Region', { value: f.region, placeholder: 'us-east-1', hint: 'Leave empty if your provider does not mention one.' }, set('region'));
      break;
    case 'webdav':
      boxes.location = field(c, 'Folder address', { value: f.location, placeholder: 'https://cloud.example.com/remote.php/dav/files/me/Obsidian', hint: `A folder that will hold ${forShare ? 'the shared folder' : 'this vault'}. It is created if missing.` }, set('location'));
      boxes.user = field(c, 'User name', { value: f.user }, set('user'));
      boxes.password = field(c, 'Password', { value: k.password, password: true, hint: 'For Nextcloud, create an app password in its security settings.' }, (v) => (k.password = v));
      break;
  }
  if (provider === 'webdav') return boxes;
  boxes.bucket = field(c, 'Bucket', { value: f.bucket, placeholder: 'my-notes' }, set('bucket'));
  boxes.access = field(c, provider === 'b2' ? 'Key ID' : 'Access key ID', { value: k.access }, (v) => (k.access = v));
  boxes.secret = field(
    c,
    provider === 'b2' ? 'Application key' : 'Secret access key',
    { value: k.secret, password: true, hint: `Use a key that can only reach ${forShare ? 'this folder in the bucket' : 'this bucket'}. It is kept in this device's secure storage.` },
    (v) => (k.secret = v),
  );
  boxes.prefix = field(c, 'Folder in bucket', { value: f.prefix, hint: forShare ? 'Filled in for you. Everyone who joins uses the same folder.' : 'Lets one bucket hold several vaults. Filled in for you.' }, set('prefix'));
  if (provider === 's3') {
    const row = c.createEl('label', { cls: 'coffer-check' });
    const box = row.createEl('input', { attr: { type: 'checkbox' } });
    box.checked = f.pathStyle;
    box.addEventListener('change', () => (f.pathStyle = box.checked));
    row.appendText(' Path-style addresses (MinIO and most self-hosted servers need this)');
  }
  return boxes;
}

/** The storage settings the form describes, or an error saying what is missing. */
export function formStorage(provider: Provider, f: StorageForm, k: Keys): Partial<Settings> {
  const storage = storageSettings(provider, f);
  if (provider === 'webdav' ? !k.password : !k.access.trim() || !k.secret.trim()) throw new Error(provider === 'webdav' ? 'Enter the password.' : 'Enter the keys.');
  return storage;
}

/** The checkbox that makes a device only receive changes. `locked` keeps it on, as when an invite says so. */
export function readOnlyBox(c: HTMLElement, value: boolean, onChange: (v: boolean) => void, locked = false): void {
  const row = c.createEl('label', { cls: 'coffer-check' });
  const box = row.createEl('input', { attr: { type: 'checkbox' } });
  box.checked = value || locked;
  box.disabled = locked;
  box.addEventListener('change', () => onChange(box.checked));
  row.appendText(' Only receive changes');
  c.createDiv({ cls: 'coffer-hint', text: 'This device never writes to storage, so keys that may only read are enough. What you change here stays here.' });
}

/** A store that reaches `storage` with keys `k`, as typed into a form and not kept yet. */
export function trialStore(storage: Storage, k: Keys) {
  const values: Record<string, string> = { a: k.access.trim(), s: k.secret.trim(), p: k.password };
  return openRemote(remoteSpec({ ...storage, accessKeySecret: 'a', secretKeySecret: 's', webdavPasswordSecret: 'p' }, (n) => values[n] ?? ''), obsidianHttp);
}

/**
 * Checks that `storage` works with keys `k`; true when it already holds synced data. Fails in words the user can act on.
 * With `readOnly` it only reads, and storage that holds nothing yet is refused.
 */
export async function tryStorage(base: Storage, storage: Partial<Storage>, k: Keys, readOnly = false): Promise<boolean> {
  const trial: Storage = { ...base, ...storage };
  const store = trialStore(trial, k);
  let exists: boolean;
  try {
    const report = await checkStore(store, readOnly);
    const bad = report.checks.find((x) => !x.ok);
    if (bad) throw new Error(bad.detail ?? bad.name);
    exists = await Repo.exists(store);
  } catch (e) {
    throw new Error(connectError(errorText(e), trial.storageType));
  }
  if (readOnly && !exists) throw new Error('This storage holds no synced vault yet. A device that only receives changes needs a vault set up from another device first.');
  return exists;
}

/** The setup link as a code for a phone's camera, and what to do with it. The code holds the link and nothing else, so what protects one protects the other. */
export function phoneCode(c: HTMLElement, link: string): void {
  qrImage(c, link, 'Code with the setup link, for the camera of your phone');
  c.createDiv({
    cls: 'coffer-hint',
    text: 'On your phone, install Coffer in a new, empty vault. Then point the camera at this code and open the link it shows: Coffer asks for the passphrase there. The code is encrypted with your passphrase, as the link is.',
  });
}

/** The code on its own, for a device that is set up already. */
export class PhoneCodeModal extends Modal {
  private link: string;

  constructor(app: App, link: string) {
    super(app);
    this.link = link;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal');
    this.setTitle('Add your phone');
    phoneCode(this.contentEl, this.link);
    button(buttonRow(this.contentEl), 'Close', () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class SetupModal extends Modal {
  private plugin: CofferPlugin;
  private step: Step;
  private provider: Provider = 'r2';
  private form: StorageForm;
  private keys = { access: '', secret: '', password: '' };
  private storage: Partial<Settings> = {};
  private exists = false;
  private readOnly = false;
  private passphrase = '';
  private repeat = '';
  private code: string;
  private joined = false;
  private shown = false;
  /** Another one with each step, and once the window closes: what a check finds is only for the step it was started from. */
  private visit = {};
  private busy = false;
  private wrong?: Wrong;
  /** The boxes of the form on show, from the top; the place for what is wrong with none of them; and the button that goes on. */
  private boxes: Partial<Record<SetupBox, Box>> = {};
  private problem?: HTMLElement;
  private onward?: { button: ButtonComponent; text: string };
  /** What joining would add to the synced vault, asked about first, and what goes on with it. */
  private question?: { count: JoinCount; readOnly: boolean; join: () => Promise<void> };
  private result?: SyncResult;
  /** The generated passphrase on show. */
  private suggested?: string;
  /** The setup link, made as soon as the last step shows, so that copying it happens in the tap: '' while it is being made. */
  private link?: string;
  private unsubscribe?: () => void;

  constructor(app: App, plugin: CofferPlugin, start: 'start' | 'new' | 'join', code = '') {
    super(app);
    this.plugin = plugin;
    this.step = start === 'new' ? 'provider' : start;
    this.code = code;
    this.form = { location: '', bucket: '', prefix: folderFor(app.vault.getName()), user: '', region: '', pathStyle: true };
  }

  onOpen(): void {
    this.shown = true;
    this.modalEl.addClass('coffer-modal');
    this.unsubscribe = this.plugin.onChange(() => {
      if (this.step === 'syncing') this.render();
    });
    this.render();
  }

  onClose(): void {
    this.shown = false;
    this.visit = {};
    this.unsubscribe?.();
    this.contentEl.empty();
  }

  private go(step: Step): void {
    this.step = step;
    this.visit = {};
    this.wrong = undefined;
    this.busy = false;
    this.render();
  }

  private render(): void {
    if (this.shown) keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    this.contentEl.empty();
    this.boxes = {};
    this.problem = undefined;
    this.onward = undefined;
    const steps: Record<Step, () => void> = {
      start: () => this.startStep(),
      provider: () => this.providerStep(),
      storage: () => this.storageStep(),
      passphrase: () => this.passphraseStep(),
      join: () => this.joinStep(),
      look: () => this.lookStep(),
      syncing: () => this.syncingStep(),
      done: () => this.doneStep(),
    };
    steps[this.step]();
    this.showWrong();
  }

  /** Says what is wrong in the form as it stands. It is not drawn again, so the cursor stays and a phone keeps its keyboard open. */
  private showWrong(): void {
    for (const box of Object.values(this.boxes)) boxError(box, '');
    this.problem?.empty();
    if (!this.wrong) return;
    const { text, box: at } = this.wrong;
    const box = at && this.boxes[at];
    if (box) return boxError(box, text);
    if (!this.problem) return;
    message(this.problem, text);
    this.problem.scrollIntoView({ block: 'nearest' });
  }

  private fail(wrong: Wrong): void {
    this.busy = false;
    this.wrong = wrong;
    keepPlace(this.contentEl, () => {
      this.onward?.button.setButtonText(this.onward.text).setDisabled(false);
      this.showWrong();
    });
  }

  /** Marks the form as being checked, its button saying `text`, and returns the visit that what is found belongs to. */
  private checking(text: string): object {
    this.busy = true;
    this.wrong = undefined;
    keepPlace(this.contentEl, () => {
      this.onward?.button.setButtonText(text).setDisabled(true);
      this.showWrong();
    });
    return this.visit;
  }

  /** The foot of a form: what is wrong with no one box, the way back, and the button that goes on. */
  private foot(back: string, goBack: () => void, text: string, act: () => unknown): void {
    this.problem = this.contentEl.createDiv();
    const row = buttonRow(this.contentEl);
    button(row, back, goBack);
    this.onward = { button: button(row, text, act, 'cta', `${this.step} onward`), text };
  }

  private intro(text: string): void {
    this.contentEl.createEl('p', { cls: 'coffer-intro', text });
  }

  private startStep(): void {
    this.setTitle('Set up sync');
    this.intro('Keep this vault in sync across your devices through storage you own. Files are encrypted on this device before they leave it.');
    choice(this.contentEl, 'This is my first device', 'Connect your storage and choose a passphrase.', () => this.go('provider'));
    choice(this.contentEl, 'I already sync another device', 'Paste the setup link from that device.', () => this.go('join'));
  }

  private providerStep(): void {
    this.setTitle('Where should the vault be stored?');
    for (const p of PROVIDERS) {
      choice(this.contentEl, p.name, p.hint, () => {
        this.provider = p.id;
        this.go('storage');
      });
    }
    button(buttonRow(this.contentEl), 'Back', () => this.go('start'));
  }

  private storageStep(): void {
    const c = this.contentEl;
    this.setTitle(PROVIDERS.find((p) => p.id === this.provider)!.name);
    const { text, topic } = storageGuide(this.provider);
    guideLink(c, text, topic);
    this.boxes = storageFields(c, this.provider, this.form, this.keys);
    returnThrough(Object.values(this.boxes), () => this.connect());
    readOnlyBox(c, this.readOnly, (v) => (this.readOnly = v));
    this.foot('Back', () => this.go('provider'), 'Connect', () => this.connect());
  }

  private async connect(): Promise<void> {
    if (this.busy) return;
    try {
      this.storage = formStorage(this.provider, this.form, this.keys);
    } catch (e) {
      return this.fail({ text: errorText(e), box: unfinishedBox(this.provider, this.form, this.keys) });
    }
    const visit = this.checking('Checking…');
    try {
      const exists = await tryStorage(this.plugin.settings, this.storage, this.keys, this.readOnly);
      if (this.visit !== visit) return;
      this.exists = exists;
      // A phone whose keyboard is open keeps it for the next step.
      const typing = Object.values(this.boxes).some((box) => box === box.ownerDocument.activeElement);
      this.go('passphrase');
      if (typing) this.boxes.passphrase?.focus();
    } catch (e) {
      if (this.visit === visit) this.fail(connectFailure(e));
    }
  }

  private passphraseStep(): void {
    const c = this.contentEl;
    const act = () => this.begin();
    if (this.exists) {
      this.setTitle('Enter the passphrase');
      this.intro('This storage already holds a synced vault. Enter the passphrase chosen on your first device.');
      this.boxes.passphrase = field(c, 'Passphrase', { value: this.passphrase, password: true, onEnter: act }, (v) => (this.passphrase = v));
    } else {
      this.setTitle('Choose a passphrase');
      this.intro(
        'It encrypts your files before they leave this device, and you type it once on each of your devices. ' +
          'If it is lost, the synced copy cannot be read, so keep it in a password manager.',
      );
      this.boxes = passphraseFields(c, { passphrase: this.passphrase, repeat: this.repeat, suggested: this.suggested }, { hint: `At least ${MIN_PASSPHRASE} characters.`, changed: (v) => void Object.assign(this, v), onEnter: act });
    }
    this.foot('Back', () => this.go('storage'), 'Start syncing', act);
  }

  private async begin(): Promise<void> {
    if (this.busy) return;
    const problem = passphraseProblem(this.passphrase, this.repeat, this.exists);
    if (problem) return this.fail({ text: problem, box: newPassphraseBox(this.passphrase, this.repeat, problem) });
    const { passphrase, readOnly, storage } = this;
    const k = { ...this.keys };
    const keep = async () => {
      const secrets = this.app.secretStorage;
      const name = (base: string) => secretName(base, this.app.vault.getName());
      if (this.provider === 'webdav') secrets.setSecret(name(IDS.password), k.password);
      else {
        secrets.setSecret(name(IDS.access), k.access.trim());
        secrets.setSecret(name(IDS.secret), k.secret.trim());
      }
      secrets.setSecret(name(IDS.passphrase), passphrase);
      Object.assign(this.plugin.settings, storage, {
        accessKeySecret: this.provider === 'webdav' ? this.plugin.settings.accessKeySecret : name(IDS.access),
        secretKeySecret: this.provider === 'webdav' ? this.plugin.settings.secretKeySecret : name(IDS.secret),
        webdavPasswordSecret: this.provider === 'webdav' ? name(IDS.password) : this.plugin.settings.webdavPasswordSecret,
        passphraseSecret: name(IDS.passphrase),
        readOnly,
      });
      await this.plugin.saveSettings();
    };
    if (!this.exists) return this.start('passphrase', () => this.plugin.startVault(keep));
    const visit = this.checking('Checking…');
    const settings = { ...this.plugin.settings, ...storage, readOnly };
    await this.look(visit, settings, trialStore(settings, k), passphrase, 'passphrase', keep);
  }

  private joinStep(): void {
    const c = this.contentEl;
    this.setTitle('Join your synced vault');
    this.intro('On a device that already syncs, open Settings → Coffer and tap "Copy setup link". Paste it here, or open the link on this device.');
    const link = field(c, 'Setup link', { value: this.code, multiline: true, placeholder: 'obsidian://coffer?setup=…' }, (v) => (this.code = v));
    link.addClass('coffer-code');
    const paste = buttonRow(c);
    button(paste, 'Paste', async () => {
      try {
        this.code = await navigator.clipboard.readText();
        link.value = this.code;
        boxError(link, '');
      } catch {
        new Notice('Could not read the clipboard. Long-press the box and choose Paste.');
      }
    });
    const passphrase = field(c, 'Passphrase', { value: this.passphrase, password: true }, (v) => (this.passphrase = v));
    this.boxes = { link, passphrase };
    returnThrough([link, passphrase], () => this.joinWith());
    readOnlyBox(c, this.readOnly, (v) => (this.readOnly = v));
    this.foot('Back', () => this.go('start'), 'Connect', () => this.joinWith());
  }

  private async joinWith(): Promise<void> {
    if (this.busy) return;
    const { passphrase, readOnly } = this;
    const code = setupCodeFrom(this.code);
    const wrong = linkFormProblem(code, passphrase);
    if (wrong) return this.fail(wrong);
    const visit = this.checking('Connecting…');
    let opened: Awaited<ReturnType<typeof decodeSetupCode>>;
    try {
      opened = await decodeSetupCode(code, passphrase, this.app.vault.getName());
    } catch (e) {
      if (this.visit === visit) this.fail(linkFailure(e));
      return;
    }
    const keys = new Map(opened.secrets);
    const settings = { ...this.plugin.settings, ...opened.settings, readOnly };
    await this.look(visit, settings, openRemote(remoteSpec(settings, (n) => keys.get(n) ?? ''), obsidianHttp), passphrase, 'join', () => this.plugin.importSetupCode(code, passphrase, readOnly));
  }

  /**
   * Looks at the synced vault in `store`, which `settings` would sync with, then starts syncing: at once, or when this vault
   * holds files that one lacks, once asked. Nothing is kept here until then: `keep` does that. `from` is the step it is for.
   */
  private async look(visit: object, settings: Settings, store: RemoteStore, passphrase: string, from: 'join' | 'passphrase', keep: () => Promise<void>): Promise<void> {
    const { app, plugin } = this;
    const { configDir } = app.vault;
    let count: JoinCount | undefined;
    try {
      // Opened by a link that started the app, this window can be here before Obsidian has read the vault, which then looks empty.
      await new Promise<void>((ready) => app.workspace.onLayoutReady(ready));
      count = await lookBeforeJoining(store, passphrase, new ObsidianFS(app, false, () => []), syncConfig(settings, configDir, `${configDir}/plugins/${plugin.manifest.id}`));
    } catch (e) {
      if (this.visit === visit) this.fail(lookFailure(e, from === 'join', settings.storageType, settings.readOnly));
      return;
    }
    if (this.visit !== visit) return;
    const join = () => this.start(from, keep);
    if (!count) return join();
    this.question = { count, readOnly: settings.readOnly, join };
    this.go('look');
  }

  private lookStep(): void {
    const { count, readOnly, join } = this.question!;
    const q = joinQuestion(this.app.vault.getName(), count, readOnly);
    this.setTitle('Is this the right vault?');
    this.intro(q.text);
    this.contentEl.createDiv({ cls: 'coffer-hint', text: q.hint });
    this.foot('Cancel', () => this.close(), q.join, join);
  }

  /** Keeps the settings and runs the first sync, also with the window closed. `back` is the step to go back to when it fails. */
  private async start(back: 'join' | 'passphrase', keep: () => Promise<void>): Promise<void> {
    this.joined = back === 'join';
    this.go('syncing');
    try {
      await keep();
    } catch (e) {
      this.go(back);
      this.fail({ text: errorText(e) });
      if (!this.shown) this.tellEnd(notSetUp(e), () => this.open());
      return;
    }
    while (this.plugin.running) await new Promise((r) => window.setTimeout(r, 300));
    const before = this.plugin.problems();
    const out = await this.plugin.sync(true, false, true);
    this.result = out.result;
    const p = out.problem;
    this.go(p ? back : 'done');
    if (p) this.fail({ text: `${p.title}. ${p.detail}`, ...(p.id === 'passphrase' && { box: 'passphrase' }) });
    if (this.shown) return;
    const end = endNotice(out, before, !this.joined);
    if (!end) return;
    this.tellEnd(end, () => {
      if (p) this.plugin.openStatus();
      else if (!this.joined) this.open();
    });
  }

  /** How it ended, with the window closed. It stays until tapped: whoever closed the window may be away by now. */
  private tellEnd({ title, detail }: { title: string; detail: string }, tapped: () => void): void {
    const notice = new Notice(this.plugin.fragment(title, detail), 0);
    this.plugin.register(() => notice.hide());
    notice.containerEl.addClass('coffer-notice');
    notice.containerEl.addEventListener('click', tapped);
  }

  private syncingStep(): void {
    this.setTitle('Syncing…');
    this.contentEl.createEl('p', { cls: 'coffer-progress', text: this.plugin.progress || 'Connecting to the storage…' });
    this.intro(
      'The first sync of a large vault can take a while. It is fine to close this window: syncing carries on, and a notice says how it ended. ' +
        'Quitting Obsidian is fine too: the sync carries on where it stopped once this vault is open again.',
    );
  }

  private doneStep(): void {
    const c = this.contentEl;
    this.setTitle('All set');
    this.intro(inSyncText(this.result));
    if (!this.joined) {
      this.intro('Next, add your other devices: install Coffer there, choose "I already sync another device", and paste this link. It is encrypted with your passphrase.');
      if (this.link === undefined) {
        this.link = '';
        this.plugin.setupLink().then(
          (link) => (this.link = link),
          (e) => (this.wrong = { text: `Could not make the link: ${errorText(e)}` }),
        ).finally(() => {
          if (this.step === 'done') this.render();
        });
      }
      this.problem = c.createDiv();
      const row = buttonRow(c);
      button(row, this.link || this.wrong ? 'Copy setup link' : 'Preparing…', async () => {
        try {
          await navigator.clipboard.writeText(this.link!);
          new Notice('Setup link copied.');
        } catch (e) {
          new Notice(`Could not copy the setup link: ${errorText(e)}`, 8000);
        }
      }, 'plain', 'copy').setDisabled(!this.link);
      const code = c.createDiv();
      const show = button(row, 'Show a code for your phone', () => {
        const open = !code.hasChildNodes();
        code.empty();
        if (open) phoneCode(code, this.link!);
        show.setButtonText(open ? 'Hide the code' : 'Show a code for your phone');
        if (open) code.scrollIntoView({ block: 'nearest' });
      }).setDisabled(!this.link);
    }
    button(buttonRow(c), 'Done', () => this.close(), 'cta');
  }
}
