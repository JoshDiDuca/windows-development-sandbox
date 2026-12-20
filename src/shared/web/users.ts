// Web users (docs/web-ui.md#other-people-on-this-pc): the rules for their names and passwords, in one place for the
// server, the operations and the browser.

export const WEB_USER_ROLES = ['view', 'control'] as const;
export type WebUserRole = (typeof WEB_USER_ROLES)[number];
export const MAX_WEB_USERS = 32;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;
/** Lower case letters, digits, dots, dashes and underscores; 1 to 32, starting with a letter or digit. */
export const WEB_USER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Names that would read like the system in the audit log and the page. */
const RESERVED = ['owner', 'you', 'admin', 'administrator', 'system'] as const;

/** A typed name as it is kept: trimmed, lower case. */
export function normalizeUserName(text: string): string {
  return text.trim().toLowerCase();
}

/** What is wrong with a (normalised) name, or null. */
export function userNameProblem(name: string): string | null {
  if (!name) return 'Type a name.';
  if (!WEB_USER_NAME_PATTERN.test(name))
    return 'A name is 1 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.';
  if ((RESERVED as readonly string[]).includes(name))
    return '"' + name + '" is kept for the system. Pick another name.';
  return null;
}

/** What is wrong with a new password for this user, or null. */
export function passwordProblem(password: string, name: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'At least ' + PASSWORD_MIN_LENGTH + ' characters.';
  if (password.length > PASSWORD_MAX_LENGTH) return 'At most ' + PASSWORD_MAX_LENGTH + ' characters.';
  if (password.trim().toLowerCase() === name) return 'Not the same as the name.';
  return null;
}
