// The 48 px header on every page: the brand, the sandbox's state (a menu with its own actions), the search box that opens
// the palette, the colour scheme and the signed-in user's menu (name, role, Sign out).
import {
  ActionIcon,
  Menu,
  Tooltip,
  UnstyledButton,
  useComputedColorScheme,
  useMantineColorScheme,
} from '@mantine/core';
import { IconBox, IconDeviceDesktop, IconLogout, IconMoon, IconSearch, IconSun, IconUser } from '@tabler/icons-react';
import { accessLabel, isUser } from '../access';
import { api } from '../api';
import type { RpcConnectionState } from '../rpc/client';
import { SandboxMenu } from './SandboxMenu';
import { palette } from './spotlight';

function SchemeMenu() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const dark = useComputedColorScheme('light') === 'dark';
  return (
    <Menu position="bottom-end" width={190}>
      <Menu.Target>
        <Tooltip label="Colours">
          <ActionIcon size="lg" aria-label="Colours">
            {dark ? <IconMoon size={17} stroke={1.7} /> : <IconSun size={17} stroke={1.7} />}
          </ActionIcon>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item
          leftSection={<IconDeviceDesktop size={15} />}
          onClick={() => setColorScheme('auto')}
          fw={colorScheme === 'auto' ? 700 : undefined}
        >
          Follow Windows
        </Menu.Item>
        <Menu.Item
          leftSection={<IconSun size={15} />}
          onClick={() => setColorScheme('light')}
          fw={colorScheme === 'light' ? 700 : undefined}
        >
          Light
        </Menu.Item>
        <Menu.Item
          leftSection={<IconMoon size={15} />}
          onClick={() => setColorScheme('dark')}
          fw={colorScheme === 'dark' ? 700 : undefined}
        >
          Dark
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

function UserMenu() {
  return (
    <Menu position="bottom-end" width={230}>
      <Menu.Target>
        <Tooltip label="Account">
          <ActionIcon size="lg" aria-label="Account">
            <IconUser size={17} stroke={1.7} />
          </ActionIcon>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>{accessLabel()}</Menu.Label>
        {isUser() && (
          <Menu.Item
            leftSection={<IconLogout size={15} />}
            onClick={() => void api.logout().finally(() => window.location.reload())}
          >
            Sign out
          </Menu.Item>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

export function Header({ connection }: { readonly connection: RpcConnectionState }) {
  return (
    <div className="header-bar">
      <div className="brand">
        <div className="brand-mark" aria-hidden="true">
          <IconBox size={15} stroke={2} />
        </div>
        Sandbox
      </div>
      <SandboxMenu connection={connection} />
      <div className="header-spacer" />
      <UnstyledButton onClick={() => palette.open()} className="search-button" aria-label="Search pages and settings">
        <IconSearch size={15} stroke={1.8} />
        <span className="search-button-text">Search or run a command</span>
        <span className="kbd-hint">Ctrl K</span>
      </UnstyledButton>
      <SchemeMenu />
      <UserMenu />
    </div>
  );
}
