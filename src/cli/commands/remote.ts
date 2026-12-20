// `sandbox remote [name] [--browser]`: the menu over the web UI of this PC (its owner's program), signed in as a web
// user with a name and password (docs/web-ui.md#other-people-on-this-pc). Every action is checked against that user's
// role and written to the owner's audit log; --browser opens the sign-in page instead.
import { allows, type Caller } from '../../app/kernel/index.js';
import { askName, askSecret } from '../../core/prompt.js';
import { fail, safeText } from '../../core/util/index.js';
import { runningOwner } from '../../host/sharing/index.js';
import { openBrowser } from '../../host/web/index.js';
import { RemoteMenu } from '../menu/remote-menu.js';
import { remoteClient } from '../services/remote-client.js';
import { App } from '../tui/index.js';
import { requireOnPc, type Context } from './context.js';

const NO_TERMINAL = 'Run it in a terminal.';

export async function remote(ctx: Context): Promise<number> {
  requireOnPc('remote');
  const port = ctx.loaded.config.web.port;
  if (ctx.options.raw.browser === true) {
    const address = 'http://127.0.0.1:' + port + '/';
    openBrowser(address);
    console.log('Opened ' + address + ' in your browser. Sign in with the name and password its owner gave you.');
    return 0;
  }
  const name = ctx.options.positionals[0] ?? (await askName('Your web user name', NO_TERMINAL));
  const password = name ? await askSecret('Password for ' + safeText(name), NO_TERMINAL) : '';
  if (!name || !password) return fail('Type your name and password.');
  const { client, name: who, role } = await remoteClient(port, { name, password });
  const caller: Caller = { kind: 'user', id: '', name: who, role };
  const owner = runningOwner();
  const ownerName = owner.kind === 'other' ? owner.user : 'the owner';
  const app = new App();
  try {
    await new RemoteMenu(app, ctx, client, ownerName, caller).start();
  } finally {
    app.close();
    client.close();
  }
  if (!allows(caller, 'control')) console.log('You had view access: nothing was changed.');
  return 0;
}
