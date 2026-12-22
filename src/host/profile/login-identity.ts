// Whose a login is, so a switch never stores one account's login under another's name. Pure: it takes the parsed or
// raw login and answers; values are compared, never shown. 'unknown' means it cannot be told, and nothing is then
// overwritten.

export type Match = 'same' | 'different' | 'unknown';

/** What a login says about its owner. */
export interface LoginMarks {
  /** Account, e-mail and user ids. Rotating tokens do not change these. */
  readonly ids: ReadonlySet<string>;
  /** Refresh tokens and API keys: equal ones mean the same login. */
  readonly secrets: ReadonlySet<string>;
  /** When the login was last renewed or runs out (ms), to tell which of two copies is newer. */
  readonly age: number | null;
}

interface ClaudeMarks extends LoginMarks {
  readonly email: string | null;
  readonly uuid: string | null;
  readonly org: string | null;
}

const object = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The marks of a Claude subscription: `.credentials.json` and the `oauthAccount` block of `.claude.json`. */
export function claudeMarks(credentials: unknown, oauthAccount: unknown): ClaudeMarks {
  const file = object(credentials);
  const oauth = object(file.claudeAiOauth);
  const account = object(oauthAccount);
  const fileOrg = text(file.organizationUuid);
  const accountOrg = text(account.organizationUuid);
  // The two files disagree (a switch cut off between them): the account block does not describe these tokens.
  const torn = fileOrg !== null && accountOrg !== null && fileOrg !== accountOrg;
  const email = torn ? null : (text(account.emailAddress)?.toLowerCase() ?? null);
  const uuid = torn ? null : text(account.accountUuid);
  const org = fileOrg ?? accountOrg;
  const refresh = text(oauth.refreshToken);
  return {
    email,
    uuid,
    org,
    ids: new Set([uuid, email].filter((v) => v !== null)),
    secrets: new Set(refresh === null ? [] : [refresh]),
    age: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null,
  };
}

/** Whether two Claude logins are one account (the same person in another organization is another account). */
export function compareClaude(a: ClaudeMarks, b: ClaudeMarks): Match {
  if (a.org !== null && b.org !== null && a.org !== b.org) return 'different';
  if (a.uuid !== null && b.uuid !== null) return a.uuid === b.uuid ? 'same' : 'different';
  if (a.email !== null && b.email !== null) return a.email === b.email ? 'same' : 'different';
  return 'unknown';
}

/** Keys (JSON, TOML or .env) that name the owner of a login. */
const ID_KEY = /^(account_?(id|uuid)|user_?(id|uuid|email)|email(_?address)?|sub|login|active)$/i;
/** Keys that hold a lasting secret; access and id tokens rotate too fast to say anything. */
const SECRET_KEY = /(refresh|api_?key|token|secret|^key$)/i;
const SHORT_LIVED = /(access|id_?token|expir|count|max|limit|url|endpoint|type)/i;
const AGE_KEY = /^(last_refresh|expiry_date|expires_?at|expires)$/i;
/** `"key": "value"`, `key = 'value'` or `KEY=value`; bounded, the sandbox writes these files. */
const PAIR =
  /["']?\b([A-Za-z0-9_.-]{1,64})["']?[ \t]{0,8}[:=][ \t]{0,8}(?:"([^"\r\n]{1,8192})"|'([^'\r\n]{1,8192})'|([^\s,{}[\]"']{1,8192}))/g;
const JWT = /eyJ[A-Za-z0-9_-]{1,4096}\.(eyJ[A-Za-z0-9_-]{1,8192})\.[A-Za-z0-9_-]{1,4096}/g;

function jwtIds(payload: string): string[] {
  try {
    const claims = object(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    return [text(claims.email)?.toLowerCase(), text(claims.sub)].filter((v) => typeof v === 'string');
  } catch {
    return []; // not a token with readable claims: it names nobody
  }
}

/** The marks of any other agent's login files (their texts). */
export function fileMarks(texts: readonly string[]): LoginMarks {
  const ids = new Set<string>();
  const secrets = new Set<string>();
  let age: number | null = null;
  for (const content of texts) {
    for (const m of content.matchAll(PAIR)) {
      const key = m[1]!.split('.').pop()!;
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      if (ID_KEY.test(key)) ids.add(key.toLowerCase().replace(/_/g, '') + ':' + value.toLowerCase());
      else if (AGE_KEY.test(key)) {
        const at = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
        if (Number.isFinite(at)) age = Math.max(age ?? 0, at);
      } else if (SECRET_KEY.test(key) && !SHORT_LIVED.test(key) && value.length >= 8) secrets.add(value);
    }
    for (const m of content.matchAll(JWT)) for (const id of jwtIds(m[1]!)) ids.add('jwt:' + id);
  }
  return { ids, secrets, age };
}

/** Ids decide when both have them; else a shared lasting secret says "same", and anything else cannot be told. */
export function compareFiles(a: LoginMarks, b: LoginMarks): Match {
  if (a.ids.size && b.ids.size)
    return a.ids.size === b.ids.size && [...a.ids].every((id) => b.ids.has(id)) ? 'same' : 'different';
  return [...a.secrets].some((s) => b.secrets.has(s)) ? 'same' : 'unknown';
}

/** A live copy older than the saved one of the same account never replaces it. */
export function isOlder(live: LoginMarks, saved: LoginMarks): boolean {
  return live.age !== null && saved.age !== null && live.age < saved.age;
}

/** Saved accounts made to hold a login nobody had saved. */
export const KEPT_PREFIX = 'kept-';

export function keptName(taken: (name: string) => boolean): string {
  let n = 1;
  while (taken(KEPT_PREFIX + n)) n++;
  return KEPT_PREFIX + n;
}

/** Of several accounts that hold the same login: the active one, else one you named yourself. */
export function preferred<T extends { readonly name: string }>(owners: readonly T[], active: string | null): T | null {
  return (
    owners.find((o) => o.name === active) ?? owners.find((o) => !o.name.startsWith(KEPT_PREFIX)) ?? owners[0] ?? null
  );
}
