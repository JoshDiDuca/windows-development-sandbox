// The header's sandbox menu: the sandbox's own actions (show or hide its window, stop it ...), taken from the actions
// of the Overview's status section, so the web invents none. It is also where the palette finds them.
import { Menu } from '@mantine/core';
import { viewById, type SandboxStatus } from '../../../src/app/features/defs';
import type { Action } from '../../../src/app/kernel/index';
import { actionIcon, isDanger, offered, useAct } from '../render/actions';
import { navigate, viewPath } from '../router';
import type { RpcConnectionState } from '../rpc/client';
import { StatusPill, useSandboxState } from './StatusPill';
import { IconLayoutDashboard } from '@tabler/icons-react';

/** The sandbox's actions for this status: the status section holds the window and stop ones. */
export function sandboxActions(status: SandboxStatus | undefined): readonly Action[] {
  const view = viewById('sandbox');
  if (!view || !status) return [];
  const page = view.build({ status } as never, {} as never);
  return (page.sections.find((s) => s.id === 'status')?.actions ?? []).filter(offered);
}

export function useSandboxActions(): readonly Action[] {
  const { status } = useSandboxState();
  return sandboxActions(status);
}

export function SandboxMenu({ connection }: { readonly connection: RpcConnectionState }) {
  const { state, status } = useSandboxState();
  const act = useAct();
  const actions = sandboxActions(status);
  return (
    <Menu position="bottom-start" width={240}>
      <Menu.Target>
        <StatusPill state={state} connection={connection} />
      </Menu.Target>
      <Menu.Dropdown>
        {actions.map((a, i) => {
          const Picture = actionIcon(a);
          return (
            <Menu.Item
              key={i}
              color={isDanger(a) ? 'red' : undefined}
              leftSection={Picture ? <Picture size={15} /> : undefined}
              onClick={() => void act(a)}
            >
              {a.label}
            </Menu.Item>
          );
        })}
        {actions.length > 0 && <Menu.Divider />}
        <Menu.Item leftSection={<IconLayoutDashboard size={15} />} onClick={() => navigate(viewPath('sandbox'))}>
          Open the overview
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
