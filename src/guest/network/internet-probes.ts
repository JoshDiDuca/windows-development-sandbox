// Which sites say "the internet works" after the firewall rules go in. Pure: the self-test imports it.

/** Any one of these answering is enough: a single site being down or slow must not decide the LAN block's fate. */
export const INTERNET_PROBES = ['https://nodejs.org', 'https://github.com', 'https://registry.npmjs.org'] as const;

/** True when any probe answered. */
export function internetFromProbes(results: readonly boolean[]): boolean {
  return results.some(Boolean);
}
