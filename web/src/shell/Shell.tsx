// The app's frame (docs/design/web-ui-redesign-2026-12.md 4.2): a 48 px header on every page, the sidebar of places
// under it, the tabs of the open place, and the page. A lost connection shows as a slim bar over the top of the page,
// never pushing it, so the terminal keeps its size. Desktop only.
import { AppShell, Button } from '@mantine/core';
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { useRoute } from '../router';
import type { RpcConnectionState } from '../rpc/client';
import { useRpc } from '../rpc/hooks';
import { CurrentPageProvider } from './CurrentPage';
import { Header } from './Header';
import { useSidebarCollapsed } from './layout';
import { onPaletteWanted } from './spotlight';
import { Shortcuts } from './Shortcuts';
import { Sidebar } from './Sidebar';
import { TabStrip } from './TabStrip';

// The palette (and Mantine's spotlight) is downloaded the first time it is opened.
const CommandPalette = lazy(() => import('./CommandPalette').then((m) => ({ default: m.CommandPalette })));

interface ShellProps {
  /** The view shown (its place is highlighted). */
  readonly active?: string;
  /** The page fills the whole area below the header (the terminal). */
  readonly bare?: boolean;
  readonly children: ReactNode;
}

const BANNER: Readonly<Record<Exclude<RpcConnectionState, 'connected'>, { text: string; danger: boolean }>> = {
  reconnecting: { text: 'Connection lost. Trying again…', danger: false },
  offline: { text: 'Reconnect paused after five minutes.', danger: true },
  'signed-out': { text: 'Your access changed or expired.', danger: true },
  replaced: { text: 'A newer page took over this connection.', danger: true },
};

function ConnectionBanner({ connection }: { readonly connection: RpcConnectionState }) {
  const rpc = useRpc();
  if (connection === 'connected') return null;
  const shown = BANNER[connection];
  return (
    <div className="connection-banner" role="status" data-tone={shown.danger ? 'danger' : undefined}>
      <span>{shown.text}</span>
      {connection === 'offline' && (
        <Button size="compact-xs" variant="default" onClick={() => rpc.retryNow()}>
          Try again
        </Button>
      )}
      {connection !== 'reconnecting' && (
        <Button size="compact-xs" variant="default" onClick={() => window.location.reload()}>
          Reload
        </Button>
      )}
    </div>
  );
}

export function Shell({ active, bare = false, children }: ShellProps) {
  const rpc = useRpc();
  const route = useRoute();
  const [connection, setConnection] = useState<RpcConnectionState>('connected');
  useEffect(() => rpc.onConnection(setConnection), [rpc]);
  const [paletteWanted, setPaletteWanted] = useState(false);
  useEffect(() => onPaletteWanted(() => setPaletteWanted(true)), []);
  const collapsed = useSidebarCollapsed(bare);
  const params = route.page === 'view' ? route.params : {};
  return (
    <AppShell
      header={{ height: 48 }}
      navbar={{ width: collapsed ? 56 : 208, breakpoint: 0 }}
      padding={0}
      transitionDuration={0}
    >
      <CurrentPageProvider view={route.page === 'view' ? route.view : undefined} params={params}>
        <AppShell.Header className="app-header">
          <Header connection={connection} />
        </AppShell.Header>
        <AppShell.Navbar className="app-navbar" aria-label="Main">
          <Sidebar active={active} collapsed={collapsed} />
        </AppShell.Navbar>
        <AppShell.Main
          className="app-main"
          style={bare ? { display: 'flex', height: '100dvh', boxSizing: 'border-box', overflow: 'hidden' } : undefined}
        >
          <ConnectionBanner connection={connection} />
          {bare ? (
            children
          ) : (
            <div className="app-content">
              {active && <TabStrip view={active} params={params} />}
              {children}
            </div>
          )}
        </AppShell.Main>
        {paletteWanted && (
          <Suspense fallback={null}>
            <CommandPalette />
          </Suspense>
        )}
        <Shortcuts collapsed={collapsed} />
      </CurrentPageProvider>
    </AppShell>
  );
}
