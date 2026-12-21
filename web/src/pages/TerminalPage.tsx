// A session's terminal inside the shell: a toolbar (back, which agent or shell in which project, the connection's state,
// search, text size, full screen, close the session, detach) over xterm.js, and on touch screens a row of the keys a
// phone keyboard lacks.
import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Group,
  Menu,
  Paper,
  Text,
  TextInput,
  Tooltip,
  type MantineColor,
} from '@mantine/core';
import { useFullscreen, useHotkeys, useLocalStorage, useMediaQuery } from '@mantine/hooks';
import {
  IconArrowLeft,
  IconChevronDown,
  IconChevronUp,
  IconDots,
  IconLogout,
  IconMaximize,
  IconMinimize,
  IconPlugConnected,
  IconSearch,
  IconTextDecrease,
  IconTextIncrease,
  IconX,
} from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { queryById, type SessionsList } from '../../../src/app/features/defs';
import type { OperationAction } from '../../../src/app/kernel/index';
import { ActionButton, offered, useAct } from '../render/actions';
import { ItemIcon } from '../render/icons';
import { EmptyState } from '../render/states';
import { navigate, viewPath } from '../router';
import { useQueryData } from '../rpc/hooks';
import { pruneTerminals } from '../terminal/live-terminals';
import { FONT_SIZES, TerminalView, type TerminalHandle } from '../terminal/TerminalView';
import type { ConnectionState } from '../terminal/connection';

const SESSIONS = queryById('sessions.list');

const STATE_TEXT: Record<ConnectionState, { text: string; color: MantineColor }> = {
  connecting: { text: 'Connecting', color: 'gray' },
  connected: { text: 'Connected', color: 'green' },
  reconnecting: { text: 'Reconnecting', color: 'orange' },
  restarting: { text: 'Restarting', color: 'orange' },
  ended: { text: 'Ended', color: 'gray' },
  failed: { text: 'Connection failed', color: 'red' },
};

/** The keys a phone keyboard does not have, as the bytes a terminal sends. */
const KEY_ROW: readonly { label: string; bytes: string }[] = [
  { label: 'Esc', bytes: '\x1b' },
  { label: 'Tab', bytes: '\t' },
  { label: 'Ctrl+C', bytes: '\x03' },
  { label: '↑', bytes: '\x1b[A' },
  { label: '↓', bytes: '\x1b[B' },
  { label: '←', bytes: '\x1b[D' },
  { label: '→', bytes: '\x1b[C' },
  { label: 'Enter', bytes: '\r' },
  { label: 'Shift+Tab', bytes: '\x1b[Z' },
];

function SearchBox({ terminal, close }: { readonly terminal: TerminalHandle | null; readonly close: () => void }) {
  const [text, setText] = useState('');
  const [missing, setMissing] = useState(false);
  const find = (backwards: boolean): void => setMissing(text !== '' && !terminal?.find(text, backwards));
  const done = (): void => {
    terminal?.clearFind();
    close();
    terminal?.focus();
  };
  return (
    <Paper className="terminal-search" shadow="md" p={6} withBorder>
      <Group gap={4} wrap="nowrap">
        <TextInput
          size="xs"
          w={220}
          autoFocus
          placeholder="Find in terminal"
          value={text}
          error={missing}
          onChange={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') find(e.shiftKey);
            if (e.key === 'Escape') done();
          }}
          aria-label="Find in the terminal"
        />
        <ActionIcon aria-label="Previous match" onClick={() => find(true)}>
          <IconChevronUp size={16} />
        </ActionIcon>
        <ActionIcon aria-label="Next match" onClick={() => find(false)}>
          <IconChevronDown size={16} />
        </ActionIcon>
        <ActionIcon aria-label="Close search" onClick={done}>
          <IconX size={16} />
        </ActionIcon>
      </Group>
    </Paper>
  );
}

export function TerminalPage({ id }: { readonly id: string }) {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [detail, setDetail] = useState<string | undefined>();
  const [searching, setSearching] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [everConnected, setEverConnected] = useState(false);
  const [tries, setTries] = useState(0);
  // A phone starts small enough for a useful number of columns; a size you chose is kept.
  const [fontSize, setFontSize] = useLocalStorage<number>({
    key: 'terminal-font-size',
    defaultValue: window.matchMedia('(max-width: 36em)').matches ? 11 : 14,
  });
  const terminal = useRef<TerminalHandle | null>(null);
  const detach = useRef<() => void>(() => undefined);
  const { toggle: toggleFullscreen, fullscreen } = useFullscreen();
  const touch = useMediaQuery('(pointer: coarse)', false, { getInitialValueInEffect: false });
  const sessions = useQueryData(SESSIONS!, {}).data as SessionsList | undefined;
  const session = sessions?.sessions.find((s) => s.id === id);
  // Kept terminals of sessions that are gone are disposed.
  useEffect(() => {
    if (sessions) pruneTerminals(new Set(sessions.sessions.map((s) => s.id)));
  }, [sessions]);
  // A brand-new session may be reached before the list has it: "gone" only counts once it was listed.
  const listed = useRef(false);
  if (session) listed.current = true;

  const onState = useCallback((next: ConnectionState, text?: string) => {
    setState(next);
    setDetail(text);
  }, []);
  const onConnected = useCallback(() => setEverConnected(true), []);
  const act = useAct();
  const onReady = useCallback((close: () => void) => {
    detach.current = close;
  }, []);
  const resize = (step: number): void => {
    const at = FONT_SIZES.indexOf(fontSize as (typeof FONT_SIZES)[number]);
    const next = FONT_SIZES[Math.max(0, Math.min(FONT_SIZES.length - 1, (at < 0 ? 3 : at) + step))];
    setFontSize(next);
    terminal.current?.setFontSize(next);
  };
  // Not while the terminal's own input has focus: every key typed there belongs to the program (the toolbar has a button).
  useHotkeys([['mod+shift+F', () => setSearching(true)]], undefined, true);

  const shown = STATE_TEXT[state];
  // Ends the session and what it started (sessions.close asks first); hidden for a role that may not.
  const close: OperationAction = {
    kind: 'operation',
    op: 'sessions.close',
    label: 'End session',
    verb: 'end',
    input: { session: id },
    danger: true,
    description: 'Stop this session and every program it started',
  };
  // A session that was never reached and is gone (or will not open) says so instead of retrying on a blank screen.
  const unreachable =
    !everConnected &&
    (state === 'failed' || (state === 'reconnecting' && listed.current && sessions !== undefined && !session));
  const leave = (): void => {
    detach.current();
    navigate(viewPath('sessions'));
  };
  return (
    <div className="terminal-page" style={{ position: 'relative' }}>
      <Group gap="sm" px="sm" py={6} wrap="nowrap" className="terminal-toolbar">
        <Tooltip label="Back to sessions (the session keeps running)">
          <ActionIcon size="lg" aria-label="Back to sessions" onClick={leave}>
            <IconArrowLeft size={18} />
          </ActionIcon>
        </Tooltip>
        {session && <ItemIcon name={session.harness} size={28} />}
        <Box style={{ minWidth: 0 }}>
          <Text fw={650} size="sm" truncate lh={1.2}>
            {session ? session.harness + ' · ' + (session.projectName ?? session.cwd) : 'Session ' + id}
          </Text>
          <Text size="xs" c="dimmed" truncate lh={1.2} ff="monospace">
            {detail ?? id}
          </Text>
        </Box>
        <Badge color={shown.color} variant="dot" style={{ flex: 'none' }} visibleFrom="sm">
          {shown.text}
        </Badge>
        <Tooltip label={shown.text}>
          <Box hiddenFrom="sm" style={{ flex: 'none', display: 'flex' }} aria-label={shown.text}>
            <span
              className="status-dot"
              style={{ ['--dot' as string]: 'var(--mantine-color-' + shown.color + '-6)' }}
            />
          </Box>
        </Tooltip>
        {readOnly && (
          <Badge color="gray" variant="light" style={{ flex: 'none' }}>
            View only
          </Badge>
        )}
        <Group gap="xs" ml="auto" wrap="nowrap">
          <div className="terminal-tools" role="toolbar" aria-label="Terminal">
            <Tooltip label="Find (Ctrl+Shift+F)">
              <ActionIcon
                aria-label="Find"
                onClick={() => setSearching((s) => !s)}
                data-active={searching || undefined}
              >
                <IconSearch size={16} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="Smaller text">
              <ActionIcon aria-label="Smaller text" onClick={() => resize(-1)} visibleFrom="xs">
                <IconTextDecrease size={16} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="Larger text">
              <ActionIcon aria-label="Larger text" onClick={() => resize(1)} visibleFrom="xs">
                <IconTextIncrease size={16} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label={fullscreen ? 'Exit full screen' : 'Full screen'}>
              <ActionIcon
                aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
                onClick={() => void toggleFullscreen()}
              >
                {fullscreen ? <IconMinimize size={16} /> : <IconMaximize size={16} />}
              </ActionIcon>
            </Tooltip>
          </div>
          {state === 'failed' && !unreachable && (
            <Button size="xs" variant="default" onClick={() => terminal.current?.reconnect()}>
              Reconnect
            </Button>
          )}
          <Box visibleFrom="xs">{session?.phase === 'running' && <ActionButton action={close} size="xs" />}</Box>
          <Tooltip label="Leave this page; the session keeps running">
            <Button size="xs" variant="default" onClick={leave} visibleFrom="xs">
              Detach
            </Button>
          </Tooltip>
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <ActionIcon aria-label="More" hiddenFrom="xs" size="lg">
                <IconDots size={18} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconTextDecrease size={16} />}
                onClick={() => resize(-1)}
                closeMenuOnClick={false}
              >
                Smaller text
              </Menu.Item>
              <Menu.Item
                leftSection={<IconTextIncrease size={16} />}
                onClick={() => resize(1)}
                closeMenuOnClick={false}
              >
                Larger text
              </Menu.Item>
              <Menu.Item leftSection={<IconLogout size={16} />} onClick={leave}>
                Detach
              </Menu.Item>
              {session?.phase === 'running' && offered(close) && (
                <Menu.Item color="red" leftSection={<IconX size={16} />} onClick={() => void act(close)}>
                  End session
                </Menu.Item>
              )}
            </Menu.Dropdown>
          </Menu>
        </Group>
      </Group>
      {searching && <SearchBox terminal={terminal.current} close={() => setSearching(false)} />}
      {unreachable ? (
        <div className="terminal-gone">
          <EmptyState
            title={session ? 'Could not open this session' : 'This session has ended'}
            text={session ? 'The sandbox did not answer for it.' : 'It is no longer in the sandbox.'}
            icon={IconPlugConnected}
            action={
              <Group gap="xs">
                <Button onClick={leave}>Back to sessions</Button>
                {session && (
                  <Button
                    variant="default"
                    onClick={() => {
                      setState('connecting');
                      setDetail(undefined);
                      setTries((n) => n + 1);
                    }}
                  >
                    Reconnect
                  </Button>
                )}
              </Group>
            }
          />
        </div>
      ) : (
        <TerminalView
          key={tries}
          ref={terminal}
          sessionId={id}
          fontSize={fontSize}
          onState={onState}
          onReady={onReady}
          onReadOnly={setReadOnly}
          onConnected={onConnected}
        />
      )}
      {touch && !readOnly && !unreachable && (
        <div className="key-bar" role="toolbar" aria-label="Keys">
          {KEY_ROW.map((k) => (
            <Button
              key={k.label}
              size="compact-sm"
              variant="default"
              // Keep the focus where it is: a tap must not raise the phone keyboard or claim the session's size.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => terminal.current?.type(k.bytes)}
            >
              {k.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
