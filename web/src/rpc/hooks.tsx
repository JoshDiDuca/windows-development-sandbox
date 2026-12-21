// React's way into the RPC client: the client for the page, a query's data (live queries follow their subscription,
// the rest are TanStack Query fetches), and running an action of a page with progress, questions and the result shown
// as notifications and modals.
import { notifications } from '@mantine/notifications';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Code, Stack, Text } from '@mantine/core';
import { modals } from '@mantine/modals';
import { embeddingOf, NAV, navSections, operationById, queryById, viewById } from '../../../src/app/features/defs';
import {
  Cancelled,
  queriesToRefresh,
  type ErrorAction,
  type OperationAction,
  type QueryDef,
} from '../../../src/app/kernel/index';
import { parseRoute } from '../router';
import type { RpcClient } from './client';

const RpcContext = createContext<RpcClient | null>(null);

export function RpcProvider({ client, children }: { readonly client: RpcClient; readonly children: ReactNode }) {
  return <RpcContext.Provider value={client}>{children}</RpcContext.Provider>;
}

export function useRpc(): RpcClient {
  const client = useContext(RpcContext);
  if (!client) throw new Error('useRpc needs an RpcProvider');
  return client;
}

/** The one-time code of a new device, big, with the whole address and fingerprint and the time left. */
function CodeDialog({ output, modalId }: { readonly output: unknown; readonly modalId: string }) {
  const shown = output as {
    code?: string;
    expiresAt?: string;
    address?: string | null;
    fingerprint?: string | null;
    role?: string;
  };
  const status = useQueryData(queryById('access.status')!, {});
  const pending = (status.data as { pending?: unknown } | undefined)?.pending ?? null;
  const [seenPending, setSeenPending] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  // The code is used (the owner's status no longer waits for one): the dialog has done its job.
  useEffect(() => {
    if (pending) setSeenPending(true);
    else if (seenPending) modals.close(modalId);
  }, [pending, seenPending, modalId]);
  const left = Math.max(0, Math.round((Date.parse(shown.expiresAt ?? '') - now) / 1000));
  const clock = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
  return (
    <Stack gap="sm" align="center">
      <Text size="sm" c="dimmed" ta="center">
        Type this code on the {shown.role ?? 'new'} device.
      </Text>
      <Text
        ff="monospace"
        fw={700}
        ta="center"
        style={{ fontSize: 40, letterSpacing: 2, lineHeight: 1.1 }}
        aria-label={'Code ' + (shown.code ?? '')}
      >
        {shown.code}
      </Text>
      <Text size="sm" role="timer">
        {left > 0 ? 'Runs out in ' + clock : 'The code has run out. Make a new one.'}
      </Text>
      {shown.address && (
        <Text size="sm" ta="center" style={{ overflowWrap: 'anywhere' }}>
          On the device open <Code>{shown.address}</Code>
        </Text>
      )}
      {shown.fingerprint && (
        <Text size="xs" c="dimmed" ta="center" style={{ overflowWrap: 'anywhere' }}>
          Its certificate should be <Code>{shown.fingerprint}</Code>
        </Text>
      )}
      <Button variant="default" onClick={() => modals.close(modalId)}>
        Close
      </Button>
    </Stack>
  );
}

/** A query never asks: a question from one is answered no. */
const noQuestions = { ask: () => Promise.resolve(undefined) };

export interface QueryData {
  readonly data: unknown;
  readonly error: Error | null;
  readonly pending: boolean;
}

/** A query's result: kept fresh by its subscription when it is live, fetched once (and after actions) otherwise. */
export function useQueryData(def: QueryDef, input: unknown, enabled = true): QueryData {
  const client = useRpc();
  const queryClient = useQueryClient();
  const live = def.live !== undefined;
  const inputKey = JSON.stringify(input ?? {});
  const [failure, setFailure] = useState<Error | null>(null);
  const query = useQuery({
    queryKey: [def.id, inputKey],
    queryFn: () => client.call(def.id, input, noQuestions),
    enabled: !live && enabled,
  });
  useEffect(() => {
    if (!live || !enabled) return undefined;
    return client.subscribe(
      def.id,
      JSON.parse(inputKey) as unknown,
      (data) => {
        setFailure(null);
        queryClient.setQueryData([def.id, inputKey], data);
      },
      setFailure,
    );
  }, [client, queryClient, def.id, inputKey, live, enabled]);
  const error = failure ?? query.error;
  return { data: query.data, error, pending: query.data === undefined && !error };
}

/** The ids of the queries the open page reads: its view's, and those of the views it shows as categories. */
function openPageQueryIds(): string[] {
  const route = parseRoute(location.pathname, location.search);
  if (route.page !== 'view') return [];
  const host = embeddingOf(NAV, route.view);
  const own = host?.view ?? route.view;
  const views = [own, ...(navSections(NAV).find((n) => n.view === own)?.embeds ?? []).map((e) => e.view)];
  return views.flatMap((id) => Object.values(viewById(id)?.queries ?? {}).map((q) => q.id));
}

/** Reads again only what an operation changed (docs/design/web-ui-redesign-2026-12.md K8), not every query there is. */
function refreshAfter(queryClient: QueryClient, opId: string): Promise<void> {
  const mounted = queryClient
    .getQueryCache()
    .getAll()
    .filter((q) => q.getObserversCount() > 0)
    .map((q) => String(q.queryKey[0]));
  const ids = new Set(
    queriesToRefresh({ id: opId, affects: operationById(opId)?.affects }, mounted, openPageQueryIds()),
  );
  return queryClient.invalidateQueries({ predicate: (q) => ids.has(String(q.queryKey[0])) });
}

/** How an action ended: done (with the operation's words), or failed (with what to do), or backed out of. */
export type Outcome =
  | {
      readonly ok: true;
      readonly text: string;
      /** What the operation returned (checked by its output schema). */ readonly output: unknown;
    }
  | { readonly ok: false; readonly message: string; readonly fix?: string; readonly action?: ErrorAction }
  | { readonly ok: false; readonly cancelled: true; readonly message: string };

export interface RunOptions {
  /** A change made in place (a setting): a short note when it worked, the failure shown by the caller. */
  readonly inline?: boolean;
}

type RunFn = (
  action: OperationAction,
  values?: Readonly<Record<string, unknown>>,
  options?: RunOptions,
) => Promise<Outcome>;

/** Runs a page's operation action: questions in modals, progress and the result as notifications. */
export function useRunAction(): (
  action: OperationAction,
  values?: Readonly<Record<string, unknown>>,
  options?: RunOptions,
) => Promise<Outcome> {
  const client = useRpc();
  const queryClient = useQueryClient();
  // A failure's fix button runs the fix through this same function.
  const self = useRef<(a: OperationAction) => unknown>(() => undefined);
  const runner: RunFn = useCallback(
    async (action, values = {}, options = {}) => {
      const def = operationById(action.op);
      const id = 'op-' + Date.now();
      const said: string[] = [];
      const controller = new AbortController();
      let shown = false;
      let asking = 0;
      let done = false;
      let lastText = 'Working…';
      const progressNote = (text: string) => ({
        id,
        title: action.label,
        message: (
          <Stack gap={6} align="flex-start">
            <Text size="sm">{text}</Text>
            <Button size="compact-sm" variant="default" onClick={() => controller.abort()}>
              Stop waiting
            </Button>
          </Stack>
        ),
        loading: true,
        autoClose: false,
      });
      // No progress toast while a question is open (it would sit behind the dialog): it appears after the last answer,
      // and only when the work takes a moment.
      const showProgress = (): void => {
        if (asking > 0 || done) return;
        if (shown) notifications.update(progressNote(lastText));
        else notifications.show(progressNote(lastText));
        shown = true;
      };
      const delay = window.setTimeout(showProgress, 600);
      try {
        const output = await client.call(
          action.op,
          { ...action.input, ...values },
          {
            progress: (text) => {
              lastText = text;
              showProgress();
            },
            log: (text) => said.push(text),
            ask: async (question) => {
              asking++;
              try {
                return await (await import('../render/QuestionModal')).askInModal(question, said.splice(0));
              } finally {
                asking--;
                if (asking === 0) showProgress();
              }
            },
          },
          5 * 60_000,
          controller.signal,
        );
        done = true;
        const text = def?.text?.(output) ?? 'Done.';
        if (def?.resultView === 'dialog') {
          // A result to read out or type elsewhere: a dialog of its own, not a note in the corner.
          notifications.hide(id);
          shown = false;
          const modalId = 'result-' + id;
          modals.open({
            modalId,
            title: action.label,
            centered: true,
            children: <CodeDialog output={output} modalId={modalId} />,
          });
          return { ok: true, text, output };
        }
        const result = {
          id,
          title: options.inline ? undefined : action.label,
          message: text,
          color: 'green',
          loading: false,
          autoClose: def?.keepResult ? false : options.inline ? 2500 : 4000,
        };
        if (shown) notifications.update(result);
        else notifications.show(result);
        return { ok: true, text, output };
      } catch (e) {
        done = true;
        if (shown) notifications.hide(id);
        if (
          e instanceof Cancelled ||
          (e instanceof Error && e.message === 'Stopped waiting for this request. It may still be running on the PC.')
        )
          return { ok: false, cancelled: true, message: e.message };
        const message = e instanceof Error ? e.message : 'It did not work.';
        const fix = (e as { fix?: string }).fix ?? (said.length ? said.join(' ') : undefined);
        const step = (e as { action?: ErrorAction }).action;
        if (!options.inline) {
          const fixButton = step
            ? () => self.current({ kind: 'operation', op: step.op, input: step.input ?? {}, label: step.label })
            : undefined;
          notifications.show({
            title: message,
            message: fixButton ? (
              <Stack gap={6} align="flex-start">
                {fix && <Text size="sm">{fix}</Text>}
                <Button size="compact-sm" onClick={() => void fixButton()}>
                  {step!.label}
                </Button>
              </Stack>
            ) : (
              fix
            ),
            color: 'red',
            // An error stays until it is closed.
            autoClose: false,
          });
        }
        return { ok: false, message, fix, ...(step ? { action: step } : {}) };
      } finally {
        window.clearTimeout(delay);
        await refreshAfter(queryClient, action.op);
      }
    },
    [client, queryClient],
  );
  self.current = (a) => runner(a);
  return runner;
}
