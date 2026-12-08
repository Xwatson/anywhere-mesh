import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_BROWSER_SETTINGS = Object.freeze({
  builtin: Object.freeze({
    enabled: false,
    autoShow: false,
  }),
});

export function normalizeBrowserSettings(input, base = DEFAULT_BROWSER_SETTINGS) {
  const cur = base ?? DEFAULT_BROWSER_SETTINGS;
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const bIn = src.builtin && typeof src.builtin === 'object' && !Array.isArray(src.builtin) ? src.builtin : {};

  const builtinEnabled = typeof bIn.enabled === 'boolean' ? bIn.enabled : Boolean(cur.builtin?.enabled);
  const builtinAutoShow = typeof bIn.autoShow === 'boolean' ? bIn.autoShow : (cur.builtin?.autoShow ?? false);

  return {
    builtin: {
      enabled: builtinEnabled,
      autoShow: builtinAutoShow,
    },
  };
}

export class BrowserSettingsStore {
  constructor(stateDir, { initial = null, onChange = null } = {}) {
    this.file = stateDir ? join(stateDir, 'browser-settings.json') : null;
    this.onChange = onChange;
    this.current = initial
      ? normalizeBrowserSettings(initial)
      : this.load();
  }

  load() {
    if (!this.file || !existsSync(this.file)) return normalizeBrowserSettings({});
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return normalizeBrowserSettings(parsed);
    } catch {
      return normalizeBrowserSettings({});
    }
  }

  get() {
    return structuredClone(this.current);
  }

  update(patch) {
    const prev = this.current;
    const next = normalizeBrowserSettings(patch, prev);
    this.current = next;
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(tmp, this.file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    this.onChange?.(next, prev);
    return this.get();
  }
}
