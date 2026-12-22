import type { CommandName } from '../manifest.js';
import { requireOnPc, type Context } from './context.js';
import { launch } from './launch/index.js';
import { setup } from './setup/index.js';
import { cleanData, showData } from '../../app/features/data/index.js';
import { attach, db, exec } from './sessions/index.js';
import { agentCommandsStatus } from '../../app/features/agent-commands/index.js';
import { listAccounts } from '../../app/features/accounts/index.js';
import { buildDiskStatus, containedStatus, showStorage } from '../../app/features/storage/index.js';
import { gitStatus } from '../../app/features/git/index.js';
import { listProjects } from '../../app/features/projects/index.js';
import { unrealOverview } from '../../app/features/unreal/index.js';
import { unityOverview } from '../../app/features/unity/index.js';
import { definitionHandler } from '../operations/index.js';
import { fail } from '../../core/util/index.js';
import {
  claudeHost,
  config,
  doctor,
  freezeReportCommand,
  hostCommand,
  logs,
  sync,
  watcher,
} from './maintenance/index.js';
import { engine } from './engine.js';
import { resume } from './resume.js';
import { vpn } from './vpn.js';
import { claudeSettingsCommand } from './claude-settings.js';
import { github } from './github.js';
import { web, webServer } from './web.js';
import { remote } from './remote.js';

export type Handler = (ctx: Context) => number | Promise<number | void>;

export const HANDLERS: Readonly<Partial<Record<string, Handler>>> = {
  launch: (ctx) => launch(ctx),
  generate: (ctx) => launch(ctx, true),
  attach: attach,
  exec: exec,
  db: db,
  resume: resume,
  // The bare command lists; its actions (save, use ...) are the operations' hints.
  account: definitionHandler(listAccounts),
  // The bare command lists; its actions (add, remove, roots ...) are the operations' hints.
  projects: definitionHandler(listProjects),
  // The bare command shows the changes; its actions (log, show, stage, commit ...) are the operations' hints.
  git: definitionHandler(gitStatus),
  sync: sync,
  logs: logs,
  'freeze-report': freezeReportCommand,
  config: config,
  doctor: doctor,
  setup: setup,
  // `data`, `data info` and `data list` show; `data remove` is `data clean` (its actions are the operations' hints).
  data: (ctx) =>
    ctx.options.positionals[0] === 'remove' ? definitionHandler(cleanData)(ctx) : definitionHandler(showData)(ctx),
  // The bare command and `info` show; `contained` alone shows the beta status (the other actions are the operations'
  // hints in src/app/features/storage).
  // The bare command and `status` show; `reset` is the operation's hint (src/app/features/storage).
  'build-disk': (ctx) => {
    const [action = 'status'] = ctx.options.positionals;
    if (action === 'status') return definitionHandler(buildDiskStatus)(ctx);
    return fail('Unknown build-disk action "' + action + '".', 'Use: sandbox build-disk or sandbox build-disk reset');
  },
  storage: (ctx) => {
    requireOnPc('storage');
    const [action = 'show', mode] = ctx.options.positionals;
    if (action === 'show' || action === 'info') return definitionHandler(showStorage)(ctx);
    if (action === 'contained' && mode === undefined) return definitionHandler(containedStatus)(ctx);
    if (action === 'contained')
      return fail(
        'Unknown action "' + mode + '" for contained storage.',
        'Use: sandbox storage contained on, off or status',
      );
    return fail(
      'Unknown storage action "' + action + '".',
      'Use: sandbox storage, sandbox storage move <folder>, sandbox storage use <folder> or sandbox storage contained on|off|status',
    );
  },
  engine: engine,
  // The bare command shows the overview; its actions (add-engine, forget-engine, launcher) are the operations' hints.
  unreal: definitionHandler(unrealOverview),
  // Same for Unity: its actions (hub, sign-in, add-bridge, remove-bridge) are the operations' hints.
  unity: definitionHandler(unityOverview),
  'host-claude': claudeHost,
  host: hostCommand,
  _watch: watcher,
  // The bare command shows the status; on and off are the operations' hints (src/app/features/agent-commands).
  'agent-commands': definitionHandler(agentCommandsStatus),
  vpn: vpn,
  'claude-settings': claudeSettingsCommand,
  github: github,
  web: web,
  remote: remote,
  _web: webServer,
} satisfies Partial<Record<CommandName, Handler>>;
