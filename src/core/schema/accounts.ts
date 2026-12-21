// accounts: which saved service sign-ins sandboxes get (the sign-ins themselves are not settings: they are kept
// encrypted by `sandbox account import|login`, or come back from a sandbox you signed in in).
import { z } from 'zod';
import { SERVICE_SPECS, usedByText, type ServiceKind } from '../../shared/accounts/kinds.js';

function share(kind: ServiceKind, how: string): z.ZodObject<{ share: z.ZodBoolean }, z.core.$strict> {
  const spec = SERVICE_SPECS[kind];
  return z.strictObject({
    share: z
      .boolean()
      .describe(
        'Hand your saved ' +
          spec.label +
          ' sign-in to sandboxes that use ' +
          usedByText(spec.usedBy) +
          ' (' +
          how +
          '). Kept encrypted on this PC; ' +
          spec.warnings.join(' ') +
          ' Yours only: a project file can only turn it off.',
      ),
  });
}

function shareAndFromPc(
  kind: ServiceKind,
  how: string,
): z.ZodObject<{ share: z.ZodBoolean; fromPc: z.ZodBoolean }, z.core.$strict> {
  return z.strictObject({
    share: share(kind, how).shape.share,
    fromPc: z
      .boolean()
      .describe(
        "Copy this PC's Perplexity app sign-in (its own Credential Manager entries and account file, nothing else) into each sandbox; needs share. " +
          "Renewing it in a sandbox may sign this PC's app out. Yours only: a project file can only turn it off.",
      ),
  });
}

export const AccountsSchema = z
  .strictObject({
    epic: share('epic', "sign in to the launcher once in a sandbox, or take this PC's from Accounts"),
    steam: share('steam', 'sign in once with sbx-steam login, or take it from a SteamCMD folder in Accounts'),
    unity: share('unity', "sign in once in a sandbox, or take this PC's licence from Accounts"),
    cfx: share('cfx', 'type the key in Accounts'),
    perplexity: share('perplexity', 'type the API key in Accounts, or import it from a .env file'),
    comet: share('comet', 'sign in to Comet once in a sandbox: it cannot be taken from this PC'),
    perplexityapp: shareAndFromPc(
      'perplexityapp',
      "sign in to the Perplexity app once in a sandbox, or turn on fromPc to copy this PC's",
    ),
  })
  .describe('Service sign-ins for sandboxes (game stores, engines, app signing, Perplexity). Manage them in Accounts.');
