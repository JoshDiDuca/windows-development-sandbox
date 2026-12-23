// The sandbox's entry points (src/guest/entries). scripts/bundle.mjs builds dist/runtime from this list and
// host/launch/stage.ts copies it into the launch folder, so nothing can be built and not shipped.

export const GUEST_ENTRIES: readonly string[] = [
  'main',
  'daemon',
  'starter',
  'view',
  'gitguard',
  'db',
  'netproxy',
  'agent',
  'agent-account',
  'tool',
];
