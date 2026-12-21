// One config file being edited: your own settings, or a project's .sandbox-config.json. One setting is changed at a
// time through jsonc-parser, so comments and formatting stay, and nothing is written unless the whole file is still
// valid.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import _ from 'lodash';
import { updateTextFile } from '../../../core/util/index.js';
import { writeFileAtomic } from '../../../shared/io/json.js';
import { DEFAULTS, loadConfig, mergeConfig, userConfigPath, withoutUnknownKeys } from '../../../core/config/index.js';
import { LOCAL_CONFIG_NAME } from '../../../core/local-config/index.js';
import { ConfigSchema, describeIssues, LocalOverridesSchema } from '../../../core/schema/index.js';
import type { Config } from '../../../core/types.js';
import { SchemaNode } from '../../kernel/index.js';

/** The user's own config, or a project's .sandbox-config.json (a smaller schema; nothing is merged with defaults). */
export type SettingsTarget = 'user' | 'project';

/** What the value is in this JSON text (undefined when it is not set there). */
export function fileValue(text: string, key: string[]): unknown {
  return _.get(parse(text) ?? {}, key);
}

/**
 * Applies one change (undefined = remove the line, back to the default) to config text and returns the new text, or
 * the problems that make the result invalid. Pure; ConfigFile writes it.
 */
export function editConfigText(
  text: string,
  key: string[],
  value: unknown,
  target: SettingsTarget = 'user',
): { text: string } | { problems: string[] } {
  // Removing a setting the file does not have changes nothing (jsonc-parser throws on it).
  const edits =
    value === undefined && fileValue(text || '{}', key) === undefined
      ? []
      : modify(text || '{}', key, value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } });
  const next = applyEdits(text || '{}', edits);
  // Settings a newer version wrote (keys this version does not know) are left in the file and do not stop a change to
  // another setting; a key typed here that does not exist still does.
  const merged = mergeConfig(DEFAULTS, parse(next) ?? {});
  const stripped = target === 'project' ? null : withoutUnknownKeys(merged);
  const typedHere = stripped?.ignored.some((k) => k === key.join('.') || k.startsWith(key.join('.') + '.')) ?? false;
  const parsed =
    target === 'project'
      ? LocalOverridesSchema.safeParse(parse(next) ?? {})
      : ConfigSchema.safeParse(stripped && !typedHere ? stripped.config : merged);
  return parsed.success
    ? { text: next.endsWith('\n') ? next : next + '\n' }
    : { problems: describeIssues(parsed.error) };
}

/** One setting to change (value undefined = remove the line, back to the default). */
export interface SettingChange {
  readonly key: string[];
  readonly value: unknown;
}

export type SettingsOutcome = 'unchanged' | 'saved' | { problems: string[] };

/** How many timestamped backups of a settings file are kept. */
export const BACKUPS_KEPT = 5;

/** Local time as YYYYMMDD-HHMMSS (a backup's name). */
function stamp(now: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    now.getFullYear() +
    p(now.getMonth() + 1) +
    p(now.getDate()) +
    '-' +
    p(now.getHours()) +
    p(now.getMinutes()) +
    p(now.getSeconds())
  );
}

/** A backup name for `file` that is not taken yet: <file>.bak-<stamp>, then -2, -3 ... */
function backupName(file: string): string {
  const base = file + '.bak-' + stamp();
  if (!fs.existsSync(base)) return base;
  for (let n = 2; ; n++) if (!fs.existsSync(base + '-' + n)) return base + '-' + n;
}

/** Keeps the newest `keep` backups made by backupName; other files (config.json.bak-1.38) are never touched. */
function pruneBackups(file: string, keep: number): void {
  const dir = path.dirname(file);
  const own = new RegExp('^' + _.escapeRegExp(path.basename(file)) + '\\.bak-\\d{8}-\\d{6}(-\\d+)?$');
  try {
    const names = fs.readdirSync(dir).filter((n) => own.test(n));
    // The stamp sorts by time; -2, -3 come after the same second's first.
    names.sort((a, b) => (a.length === b.length ? a.localeCompare(b) : a.localeCompare(b, 'en', { numeric: true })));
    for (const old of names.slice(0, Math.max(0, names.length - keep))) fs.rmSync(path.join(dir, old), { force: true });
  } catch {
    // A backup that cannot be listed or removed is left alone: the change itself already succeeded.
  }
}

export class ConfigFile {
  readonly schema: SchemaNode;
  /** The file as read in this synchronous run (see read). */
  private snapshot: { text: string; parsed: unknown } | undefined;

  constructor(
    readonly target: SettingsTarget,
    readonly file: string,
    /** The user folder a project file's backups go to (tests pass their own). */
    private readonly userFolder: string = path.dirname(userConfigPath()),
  ) {
    this.schema = new SchemaNode(target === 'project' ? LocalOverridesSchema : ConfigSchema);
  }

  static user(configPath: string | null): ConfigFile {
    return new ConfigFile('user', configPath ?? userConfigPath());
  }
  static project(dir: string, userFolder?: string): ConfigFile {
    return new ConfigFile('project', path.join(dir, LOCAL_CONFIG_NAME), userFolder);
  }

  get isProject(): boolean {
    return this.target === 'project';
  }
  get exists(): boolean {
    return fs.existsSync(this.file);
  }
  text(): string {
    return this.read().text;
  }

  /** The value written in this file (undefined = not set here). */
  valueInFile(key: string[]): unknown {
    const value: unknown = _.get(this.read().parsed, key);
    // A copy: the parsed file is shared by every read in this run.
    return value !== null && typeof value === 'object' ? structuredClone(value) : value;
  }

  /**
   * The file's text and what it parses to, read once per synchronous run: the settings list asks for every setting's
   * value (hundreds of reads), and the next run (after a key, a save or a change outside) reads the file again.
   */
  private read(): { text: string; parsed: unknown } {
    if (!this.snapshot) {
      const text = this.exists ? fs.readFileSync(this.file, 'utf8') : '';
      this.snapshot = { text, parsed: parse(text) ?? {} };
      queueMicrotask(() => (this.snapshot = undefined));
    }
    return this.snapshot;
  }

  /** Your own settings with the built-in defaults filled in (what a sandbox uses without a project file). */
  userConfig(): Config {
    const file = this.isProject ? userConfigPath() : this.file;
    try {
      return loadConfig(fs.existsSync(file) ? file : undefined).config;
    } catch {
      return loadConfig(undefined).config;
    }
  }

  /** What is in effect: for your file the merged config, for a project file only what the file sets. */
  effective(key: string[], config: Config = this.userConfig()): unknown {
    return this.isProject ? this.valueInFile(key) : _.get(config, key);
  }

  defaultOf(key: string[]): unknown {
    return _.get(DEFAULTS, key);
  }

  /**
   * Saves one setting. In your own file a value equal to the default is removed instead (no line needed). Returns
   * 'unchanged', 'saved', or the problems that stopped it.
   */
  set(key: string[], value: unknown): 'unchanged' | 'saved' | { problems: string[] } {
    return this.setMany([{ key, value }]);
  }

  /** Saves several settings with one write, keeping comments; nothing is written unless every change is valid. */
  setMany(changes: readonly SettingChange[]): 'unchanged' | 'saved' | { problems: string[] } {
    return this.write(changes, false).outcome;
  }

  /**
   * Like setMany, and when the file changes its old text is first kept as <file>.bak-<time> (the newest 5 stay).
   * No backup when nothing changes or a change is invalid. If the backup cannot be written the file is not touched.
   */
  setManyWithBackup(changes: readonly SettingChange[]): { outcome: SettingsOutcome; backup: string | null } {
    return this.write(changes, true);
  }

  /**
   * Where backups of this file are named from: next to your own file (in your user folder, with its permissions), and
   * for a project file in <user folder>\\backups\\project-config\\<hash of its path>, never inside the repository
   * where `git add -A` would commit them.
   */
  private backupBase(): string {
    if (!this.isProject) return this.file;
    const hash = crypto.createHash('sha1').update(path.resolve(this.file).toLowerCase()).digest('hex').slice(0, 12);
    return path.join(this.userFolder, 'backups', 'project-config', hash, path.basename(this.file));
  }

  private write(
    changes: readonly SettingChange[],
    backup: boolean,
  ): { outcome: SettingsOutcome; backup: string | null } {
    const made: { backup: string | null } = { backup: null };
    const config = this.isProject ? undefined : this.userConfig();
    this.snapshot = undefined;
    const outcome = updateTextFile<SettingsOutcome>(this.file, (original) => {
      let text = original;
      for (const { key, value } of changes) {
        const next =
          !this.isProject && value !== undefined && _.isEqual(value, this.defaultOf(key)) ? undefined : value;
        if (_.isEqual(next, fileValue(text, key)) && (config === undefined || _.isEqual(value, _.get(config, key))))
          continue;
        const result = editConfigText(text, key, next, this.target);
        if ('problems' in result) return { text: null, result };
        text = result.text;
      }
      if (text === original) return { text, result: 'unchanged' as const };
      if (backup && original !== '') {
        const kept = this.backupBase();
        const name = backupName(kept);
        fs.mkdirSync(path.dirname(name), { recursive: true });
        writeFileAtomic(name, original);
        made.backup = name;
      }
      return { text, result: 'saved' as const };
    });
    this.snapshot = undefined;
    if (made.backup) pruneBackups(this.backupBase(), BACKUPS_KEPT);
    return { outcome, backup: made.backup };
  }
}
