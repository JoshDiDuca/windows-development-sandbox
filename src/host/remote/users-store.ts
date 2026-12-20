// Web users (docs/web-ui.md#other-people-on-this-pc): name, role and scrypt hash, in <storage>\web\users.json (the web
// state's private folder), sealed with SecretStore. Written only by the owner's operations; the web server reads it
// again when it changes. Their sign-ins (sessions) are in access.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { fail } from '../../core/util/index.js';
import { JsonFile } from '../../shared/io/index.js';
import {
  MAX_WEB_USERS,
  normalizeUserName,
  userNameProblem,
  WEB_USER_NAME_PATTERN,
  WEB_USER_ROLES,
  type WebUserRole,
} from '../../shared/web/index.js';
import type { SecretStore } from '../secrets/index.js';
import { PasswordHashSchema, type PasswordHash } from './password.js';

const IdSchema = z.string().regex(/^[0-9a-f]{16}$/);
const IsoSchema = z.string().max(40);

export const WebUserSchema = z.strictObject({
  id: IdSchema,
  name: z.string().regex(WEB_USER_NAME_PATTERN),
  role: z.enum(WEB_USER_ROLES),
  password: PasswordHashSchema,
  createdAt: IsoSchema,
  passwordSetAt: IsoSchema,
});
export type WebUser = z.output<typeof WebUserSchema>;

const UsersDataSchema = z.strictObject({ users: z.array(WebUserSchema).max(MAX_WEB_USERS) });
type UsersData = z.output<typeof UsersDataSchema>;
const UsersFileSchema = z.strictObject({ version: z.literal(1), sealed: z.string().max(1_000_000) });

const EMPTY: UsersData = { users: [] };

export interface UserStoreOptions {
  readonly now?: () => number;
  readonly random?: (n: number) => Buffer;
  /** Makes the folder private (the web state folder already is; tests pass nothing). */
  readonly protect?: (dir: string) => void;
}

export class UserStore {
  private readonly file: JsonFile<z.output<typeof UsersFileSchema>>;
  private cache: { stamp: string; data: UsersData } | undefined;
  private readonly now: () => number;
  private readonly random: (n: number) => Buffer;

  constructor(
    readonly dir: string,
    private readonly secrets: SecretStore,
    private readonly options: UserStoreOptions = {},
  ) {
    this.file = new JsonFile(UsersFileSchema, path.join(dir, 'users.json'));
    this.now = options.now ?? Date.now;
    this.random = options.random ?? crypto.randomBytes;
  }

  /** <storage>\web. */
  static at(storageRoot: string, secrets: SecretStore, options: UserStoreOptions = {}): UserStore {
    return new UserStore(path.join(storageRoot, 'web'), secrets, options);
  }

  private stamp(): string {
    try {
      const st = fs.statSync(this.file.file);
      return st.mtimeMs + ':' + st.size;
    } catch {
      return 'none';
    }
  }

  private read(): UsersData {
    const stamp = this.stamp();
    if (this.cache?.stamp === stamp) return this.cache.data;
    let data = EMPTY;
    try {
      const raw = this.file.read();
      if (raw) {
        const parsed = UsersDataSchema.safeParse(this.secrets.openJson(raw.sealed));
        if (parsed.success) data = parsed.data;
      }
    } catch {
      // A file sealed by another user or system cannot be opened: nobody is let in by it.
    }
    this.cache = { stamp, data };
    return data;
  }

  private write(data: UsersData): void {
    const checked = UsersDataSchema.parse(data);
    fs.mkdirSync(this.dir, { recursive: true });
    this.options.protect?.(this.dir);
    this.file.write({ version: 1, sealed: this.secrets.sealJson(checked) });
    this.cache = { stamp: this.stamp(), data: checked };
  }

  list(): readonly WebUser[] {
    return this.read().users;
  }

  /** A user by the name typed (any text: never throws). */
  find(name: string): WebUser | null {
    const wanted = normalizeUserName(String(name));
    return this.read().users.find((u) => u.name === wanted) ?? null;
  }

  byId(id: string): WebUser | null {
    return this.read().users.find((u) => u.id === id) ?? null;
  }

  private missing(name: string): never {
    return fail('There is no web user called ' + name + '.', 'Check the list of web users.');
  }

  add(name: string, role: WebUserRole, password: PasswordHash): WebUser {
    const wanted = normalizeUserName(name);
    const problem = userNameProblem(wanted);
    if (problem) fail(problem);
    const users = this.read().users;
    if (users.some((u) => u.name === wanted))
      fail('There is already a web user called ' + wanted + '.', 'Pick another name, or give them a new password.');
    if (users.length >= MAX_WEB_USERS) fail('There are already ' + MAX_WEB_USERS + ' web users.', 'Remove one first.');
    const at = new Date(this.now()).toISOString();
    const user: WebUser = {
      id: this.random(8).toString('hex'),
      name: wanted,
      role,
      password,
      createdAt: at,
      passwordSetAt: at,
    };
    this.write({ users: [...users, user] });
    return user;
  }

  setPassword(name: string, password: PasswordHash): WebUser {
    const wanted = normalizeUserName(name);
    const user = this.find(wanted);
    if (!user) return this.missing(wanted);
    const next: WebUser = { ...user, password, passwordSetAt: new Date(this.now()).toISOString() };
    this.write({ users: this.read().users.map((u) => (u.id === user.id ? next : u)) });
    return next;
  }

  remove(name: string): WebUser {
    const wanted = normalizeUserName(name);
    const user = this.find(wanted);
    if (!user) return this.missing(wanted);
    this.write({ users: this.read().users.filter((u) => u.id !== user.id) });
    return user;
  }
}
