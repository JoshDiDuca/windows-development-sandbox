// Signs in from the #k= fragment (the owner's link), then removes it from the address bar, and shows the page the
// address names inside the shell: a view, or a session's terminal. Not signed in: the sign-in page (on this PC: a web
// user's name and password; on your network: the device code).
import { Center, Loader } from '@mantine/core';
import { lazy, Suspense, useEffect, useState } from 'react';
import { setAccess } from './access';
import { api, ApiError } from './api';
import { ViewPage } from './pages/ViewPage';
import { useRoute } from './router';
import { Shell } from './shell/Shell';

// The sign-in page is needed only when signed out.
const SignIn = lazy(() => import('./pages/SignIn').then((m) => ({ default: m.SignIn })));
// The terminal (xterm and its addons) is a chunk of its own: no other page downloads it.
const TerminalPage = lazy(() => import('./pages/TerminalPage').then((m) => ({ default: m.TerminalPage })));

type Auth = 'checking' | 'in' | 'out' | { readonly error: string };

/** The token from #k=<token>, or null. */
export function tokenFromFragment(hash: string): string | null {
  const match = /^#k=([0-9a-f]{64})$/.exec(hash);
  return match ? match[1] : null;
}

async function signIn(): Promise<Auth> {
  const token = tokenFromFragment(location.hash);
  if (token) {
    // The fragment never goes to the server, and must not stay in the address bar or the history.
    history.replaceState(null, '', location.pathname + location.search);
    // Try the cookie even if the token failed: bookmarked links can be stale while the session is still valid.
    try {
      await api.login(token);
    } catch {
      /* checked below */
    }
  }
  try {
    setAccess(await api.me());
    return 'in';
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return 'out';
    return { error: 'Cannot reach the sandbox web server. Check that it is running, then retry.' };
  }
}

/** Once signed in and idle, the chunks a page may need next are fetched (not the terminal's: xterm stays on demand). */
function prefetchChunks(): void {
  const run = (): void => {
    void import('./render/CategoryPage');
    void import('./render/InlineField');
    void import('./render/ActionForm');
    void import('./render/QuestionModal');
    void import('./shell/CommandPalette');
  };
  const idle = (window as { requestIdleCallback?: (f: () => void, o: { timeout: number }) => void })
    .requestIdleCallback;
  if (idle) idle(run, { timeout: 3000 });
  else window.setTimeout(run, 1500);
}

export function App() {
  const [auth, setAuth] = useState<Auth>('checking');
  const route = useRoute();
  useEffect(() => {
    if (auth === 'in') prefetchChunks();
  }, [auth]);
  useEffect(() => {
    void signIn().then(setAuth);
  }, []);

  if (auth === 'checking')
    return (
      <Center h="100dvh">
        <Loader />
      </Center>
    );
  if (auth === 'out' || typeof auth === 'object')
    return (
      <Suspense fallback={null}>
        <SignIn
          error={typeof auth === 'object' ? auth.error : undefined}
          onSignedIn={() => void signIn().then(setAuth)}
        />
      </Suspense>
    );
  if (route.page === 'terminal')
    return (
      <Shell active="sessions" bare>
        <Suspense fallback={<div className="terminal-page" aria-busy="true" />}>
          <TerminalPage id={route.id} />
        </Suspense>
      </Shell>
    );
  return (
    <Shell active={route.view}>
      <ViewPage view={route.view} params={route.params} />
    </Shell>
  );
}
