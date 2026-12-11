import { Plugin } from 'obsidian';
import type CofferPlugin from './main.ts';

/**
 * Minimal entry shell for Obsidian's `main.js`. Keeping all heavy runtime, sync engine, store,
 * UI modal, and publishing code behind a dynamic `import()` lets V8 lazy-parse the bundle with
 * zero eager top-level evaluation and ~60% less startup heap, while staying 100% single-file
 * and free of `eval()`/`new Function()`.
 */
export default class CofferBoot extends Plugin {
  private impl?: CofferPlugin;
  private unloaded = false;

  async onload(): Promise<void> {
    this.unloaded = false;
    let resolvedFired = false;
    const ref = this.app.metadataCache.on('resolved', () => {
      resolvedFired = true;
    });
    this.registerEvent(ref);

    const { default: CofferPluginCtor } = await import('./main.ts');
    if (this.unloaded) {
      this.app.metadataCache.offref(ref);
      return;
    }

    const impl = new CofferPluginCtor(this.app, this.manifest);
    impl.takeInitialResolved = () => {
      this.app.metadataCache.offref(ref);
      return resolvedFired;
    };
    this.impl = impl;
    this.addChild(impl);
    await impl.ready;
  }

  onunload(): void {
    this.unloaded = true;
    this.impl?.abortBoot();
    this.impl = undefined;
  }
}
