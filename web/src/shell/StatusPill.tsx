// The sandbox's state in the header: a dot (green ready, amber while it sets up, grey when stopped), one short phrase
// and how long it has run. It reads the same live query as the System overview (sandbox.status); its menu is
// SandboxMenu. While the socket reconnects it says so and dims, and nothing else moves.
import { Skeleton } from '@mantine/core';
import { forwardRef } from 'react';
import { queryById, syncProblem, type SandboxStatus } from '../../../src/app/features/defs';
import { ago } from '../../../src/app/kernel/index';
import { useQueryData } from '../rpc/hooks';
import type { RpcConnectionState } from '../rpc/client';

const STATUS = queryById('sandbox.status');

export interface SandboxState {
  readonly tone: 'ok' | 'warn' | 'muted' | 'danger';
  readonly text: string;
  readonly busy: boolean;
}

function minutes(startedAt: number): string {
  return ago(startedAt).replace(' ago', '');
}

export function describeState(status: SandboxStatus): SandboxState {
  const s = status.sandbox;
  if (status.shared?.limited) return { tone: 'muted', text: 'Another user’s', busy: false };
  if (!s.running) return { tone: 'muted', text: 'Stopped', busy: false };
  const ready = s.phase === 'ready';
  if (!ready) return { tone: 'warn', text: s.phase.charAt(0).toUpperCase() + s.phase.slice(1) + '…', busy: true };
  const problem = syncProblem(s);
  if (problem) return { tone: 'warn', text: 'Running · ' + problem.short, busy: false };
  return { tone: 'ok', text: 'Running' + (s.startedAt ? ' · ' + minutes(s.startedAt) : ''), busy: false };
}

/** The sandbox's state, from the live query (null while it loads). */
export function useSandboxState(): { readonly state: SandboxState | null; readonly status: SandboxStatus | undefined } {
  const { data, error } = useQueryData(STATUS!, {});
  const status = data as SandboxStatus | undefined;
  if (status) return { state: describeState(status), status };
  return { state: error ? { tone: 'danger', text: 'Not connected', busy: false } : null, status: undefined };
}

const DOT: Readonly<Record<SandboxState['tone'], string>> = {
  ok: 'var(--app-ok)',
  warn: 'var(--app-warn)',
  muted: 'var(--app-text-faint)',
  danger: 'var(--app-danger)',
};

interface PillProps extends React.ComponentPropsWithoutRef<'button'> {
  readonly state: SandboxState | null;
  readonly connection: RpcConnectionState;
}

/** The button that shows the state (and opens the menu when it sits inside Menu.Target). */
export const StatusPill = forwardRef<HTMLButtonElement, PillProps>(function StatusPill(
  { state, connection, className, ...rest },
  ref,
) {
  const stale = connection !== 'connected';
  const shown: SandboxState | null = stale ? { tone: 'warn', text: 'Reconnecting…', busy: true } : state;
  return (
    <button
      ref={ref}
      type="button"
      className={'state-button ' + (className ?? '')}
      data-stale={state && stale ? true : undefined}
      aria-live="polite"
      aria-label={shown ? 'Sandbox: ' + shown.text : 'Sandbox state'}
      {...rest}
    >
      {shown ? (
        <>
          <span
            className={'status-dot' + (shown.busy ? ' pulse' : '')}
            style={{ ['--dot' as string]: DOT[shown.tone] }}
            aria-hidden="true"
          />
          <span>{shown.text}</span>
        </>
      ) : (
        <Skeleton h={10} w={96} />
      )}
    </button>
  );
});
