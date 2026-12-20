// 1.36.0 removes the Android SDK, Flutter, React Native and the keystore, Google Play, Expo and App Store Connect
// sign-ins (docs/design/no-stubs.md). Old files still load (the values are ignored); this takes them out of config.json
// so the file says what is in use (comments stay).
import type { Migration, MigrationContext } from '../migration.js';
import { retiredIn } from '../../../core/config/index.js';
import { readFileObject, removeValues } from './config-file.js';

export const retiredSettings: Migration = {
  id: '2026-12-retired-settings',
  introducedIn: '1.36.0',
  scope: 'user',
  needsIdleSandbox: false,
  summary:
    'Removes settings of features that were never available (Android, Flutter, React Native, four app-store sign-ins).',

  applies(ctx: MigrationContext): boolean {
    const file = readFileObject(ctx.configPath);
    return file !== null && retiredIn(file).length > 0;
  },

  touches(ctx: MigrationContext): readonly string[] {
    return ctx.configPath ? [ctx.configPath] : [];
  },

  async run(ctx: MigrationContext, note: (line: string) => void): Promise<void> {
    const file = readFileObject(ctx.configPath);
    if (!ctx.configPath || !file) return;
    removeValues(ctx.configPath, retiredIn(file), 'removed (never available)', note);
  },
};
