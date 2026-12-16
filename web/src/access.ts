// What this browser may do (docs/design/remote-access.md): the owner everything; another Windows user or a paired device
// the role the owner gave them. Set once from /api/me after signing in; pages hide what the role cannot run (the server
// refuses it either way).
import { mayOpenView, NAV, navFor, operationById, viewById, type NavSection } from '../../src/app/features/defs';
import { accessNeeded, allows, type Access, type Action, type Caller } from '../../src/app/kernel/index';

let caller: Caller = { kind: 'owner' };

export function setAccess(access: Access): void {
  caller = access === 'owner' ? { kind: 'owner' } : { kind: 'device', id: '', name: '', role: access };
}

export function isOwner(): boolean {
  return caller.kind === 'owner';
}

/** Who this browser is signed in as, in a few words for the sidebar. */
export function accessLabel(): string {
  if (caller.kind === 'owner') return 'Signed in as owner';
  return caller.kind === 'device' && caller.role === 'control' ? 'Signed in · full control' : 'Signed in · view only';
}

/** May this browser open the page (a view)? Decided by the shared definitions: every query it reads is open to the role. */
export function mayView(viewId: string): boolean {
  const view = viewById(viewId);
  return view !== undefined && mayOpenView(view, caller);
}

/** The navigation this browser may use: the same pages for the same role on every surface. */
export function visibleNav(): readonly NavSection[] {
  return navFor(NAV, caller);
}

/** May this browser run the action? Links always (a terminal opens read-only for view); operations by their need. */
export function mayRun(action: Action): boolean {
  if (action.kind === 'link') return action.target.kind !== 'start-agent' || allows(caller, 'control');
  const def = operationById(action.op);
  return def !== undefined && allows(caller, accessNeeded(def, action.input));
}
