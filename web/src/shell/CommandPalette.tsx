// Ctrl+K (or /): one search over everything the web UI can reach: its pages, starting a session, the running sessions'
// terminals, and every setting by name or key (it opens the setting in Settings). Built from the same queries the pages
// read, so it never lists what a page would not offer.
import { useMantineColorScheme } from '@mantine/core';
import {
  createSpotlight,
  Spotlight,
  useSpotlight,
  type SpotlightActionData,
  type SpotlightActionGroupData,
} from '@mantine/spotlight';
import {
  IconAdjustments,
  IconKeyboard,
  IconMoon,
  IconPlus,
  IconSearch,
  IconSun,
  IconTerminal2,
} from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  NAV,
  navEntryOf,
  navSections,
  queryById,
  type SessionsList,
  type SettingsList,
} from '../../../src/app/features/defs';
import type { Action } from '../../../src/app/kernel/index';
import { mayView, visibleNav } from '../access';
import { actionIcon, offered, useAct } from '../render/actions';
import { ItemIcon } from '../render/icons';
import { NAV_ICONS } from './navIcons';
import { currentActions, useCurrentPage } from './CurrentPage';
import { useSandboxActions } from './SandboxMenu';
import { openShortcutSheet } from './Shortcuts';
import { itemAnchor } from '../render/CategoryPage';
import { navigate, viewPath } from '../router';
import { useQueryData } from '../rpc/hooks';
import { registerPalette } from './spotlight';

const [paletteStore, spotlight] = createSpotlight();

const SESSIONS = queryById('sessions.list');
const SETTINGS = queryById('settings.list');

export function CommandPalette() {
  const opened = useSpotlight(paletteStore).opened;
  useEffect(() => registerPalette(spotlight), []);
  const sessions = useQueryData(SESSIONS!, {}).data as SessionsList | undefined;
  const [settings, setSettings] = useState<SettingsList | undefined>();
  const receiveSettings = useCallback((value: SettingsList | undefined) => setSettings(value), []);
  const { setColorScheme } = useMantineColorScheme();
  const act = useAct();
  const currentPage = useCurrentPage();
  const sandbox = useSandboxActions();

  const actions = useMemo((): (SpotlightActionGroupData | SpotlightActionData)[] => {
    // Every page, with the group it sits in ("Sandbox › Overview").
    const pages: SpotlightActionData[] = navSections(visibleNav())
      .filter((s) => s.view)
      .map((s) => {
        const parent = navEntryOf(NAV, s.view as string)?.label;
        const Picture = NAV_ICONS[s.label] ?? NAV_ICONS[parent ?? ''] ?? IconSearch;
        return {
          id: 'view:' + s.view,
          label: parent && parent !== s.label ? parent + ' › ' + s.label : s.label,
          description: undefined,
          keywords: parent ? [parent] : undefined,
          leftSection: <Picture size={18} stroke={1.6} />,
          onClick: () => navigate(viewPath(s.view as string)),
        };
      });
    // The open page's own actions, the sandbox's, and the colour scheme.
    const actionRow = (id: string, a: Action): SpotlightActionData => {
      const Picture = actionIcon(a) ?? IconPlus;
      return {
        id,
        label: a.label,
        description: a.description,
        leftSection: <Picture size={18} />,
        onClick: () => void act(a),
      };
    };
    const page = currentPage();
    const commands: SpotlightActionData[] = [
      ...currentActions(page)
        .filter(offered)
        .map((a, i) => actionRow('page-action:' + i, a)),
      ...sandbox.map((a, i) => actionRow('sandbox-action:' + i, a)),
      ...(mayView('agents')
        ? [
            {
              id: 'new-session',
              label: 'New session',
              description: 'Start an agent in a project',
              leftSection: <IconPlus size={18} />,
              onClick: () => navigate(viewPath('agents')),
            },
          ]
        : []),
      ...(['auto', 'light', 'dark'] as const).map((scheme) => ({
        id: 'scheme:' + scheme,
        label: scheme === 'auto' ? 'Colours: follow Windows' : 'Colours: ' + scheme,
        leftSection: scheme === 'dark' ? <IconMoon size={18} /> : <IconSun size={18} />,
        onClick: () => setColorScheme(scheme),
      })),
      {
        id: 'shortcuts',
        label: 'Keyboard shortcuts',
        leftSection: <IconKeyboard size={18} />,
        onClick: openShortcutSheet,
      },
    ];
    const running: SpotlightActionData[] = (sessions?.sessions ?? [])
      .filter((s) => s.phase === 'running' && s.canOpen)
      .map((s) => ({
        id: 'session:' + s.id,
        label: s.harness + ' · ' + (s.projectName ?? s.cwd),
        description: 'Open the terminal · session ' + s.id,
        keywords: [s.id, s.cwd],
        leftSection: <ItemIcon name={s.harness} size={24} />,
        rightSection: <IconTerminal2 size={16} />,
        onClick: () => navigate('/s/' + s.id),
      }));
    const rows: SpotlightActionData[] = (mayView('settings') ? (settings?.rows ?? []) : []).map((r) => ({
      id: 'setting:' + r.id,
      label: r.label,
      description: r.id + (r.field.help ? ' · ' + r.field.help : ''),
      keywords: [r.id, r.category],
      leftSection: <IconAdjustments size={18} stroke={1.6} />,
      onClick: () => navigate(viewPath('settings') + '#' + itemAnchor(r.id)),
    }));
    return [
      { group: 'Pages', actions: pages },
      { group: 'Commands', actions: commands },
      ...(running.length ? [{ group: 'Sessions', actions: running }] : []),
      ...(rows.length ? [{ group: 'Settings', actions: rows }] : []),
    ];
    // `opened` rebuilds the page's actions each time the palette opens.
  }, [sessions, settings, setColorScheme, act, currentPage, sandbox, opened]);

  return (
    <>
      {opened && mayView('settings') && <SettingsQuery onData={receiveSettings} />}
      <Spotlight
        store={paletteStore}
        actions={actions}
        shortcut={[]}
        limit={12}
        highlightQuery
        scrollable
        maxHeight={480}
        nothingFound="Nothing matches"
        searchProps={{ leftSection: <IconSearch size={18} />, placeholder: 'Search pages, settings and actions…' }}
      />
    </>
  );
}

function SettingsQuery({ onData }: { readonly onData: (settings: SettingsList | undefined) => void }) {
  const settings = useQueryData(SETTINGS!, { scope: 'user' }).data as SettingsList | undefined;
  useEffect(() => onData(settings), [settings, onData]);
  return null;
}
