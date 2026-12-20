// The web UI's entry: Mantine (its static stylesheets: no CSS-in-JS script, so the CSP holds), dark or light with the
// operating system, notifications and modals, TanStack Query, and the RPC client.
import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import '@mantine/spotlight/styles.css';
import { MantineProvider } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Component, type PropsWithChildren } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { RpcClient } from './rpc/client';
import { RpcProvider } from './rpc/hooks';
import { theme } from './theme';
import './app.css';

class AppErrorBoundary extends Component<PropsWithChildren, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <main role="alert" style={{ padding: 32 }}>
          <h1>Something went wrong</h1>
          <p>{this.state.error.message}</p>
          <button onClick={() => location.reload()}>Reload</button>
        </main>
      );
    }
    return this.props.children;
  }
}

/** Notes sit at the top on a phone: at the bottom they cover the terminal's key bar and its last lines. */
function ResponsiveNotifications() {
  const narrow = useMediaQuery('(max-width: 48em)') ?? false;
  return <Notifications position={narrow ? 'top-center' : 'bottom-right'} limit={4} />;
}

const queries = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });
const rpc = new RpcClient();
// A hidden tab reads nothing but keeps its idle connection (the server stays while a page is open); a closed one closes
// it at once (the server frees it), and one the browser brings back from its cache connects again.
document.addEventListener('visibilitychange', () => rpc.setHidden(document.hidden));
window.addEventListener('online', () => rpc.retryNow());
window.addEventListener('pagehide', () => rpc.release());
window.addEventListener('pageshow', (event) => {
  if (event.persisted) rpc.resume();
});

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <QueryClientProvider client={queries}>
        <RpcProvider client={rpc}>
          <ModalsProvider>
            <ResponsiveNotifications />
            <AppErrorBoundary>
              <App />
            </AppErrorBoundary>
          </ModalsProvider>
        </RpcProvider>
      </QueryClientProvider>
    </MantineProvider>,
  );
