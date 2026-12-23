// The sidebar: the places of the navigation (NAV, as this role may use them), a line before Settings, a count where
// something runs or needs you, and a way to narrow it to icons ("[" does the same). The sandbox's state and the
// signed-in user live in the header, not here.
import { ActionIcon, Tooltip } from '@mantine/core';
import { IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand } from '@tabler/icons-react';
import { Fragment } from 'react';
import {
  attentionItems,
  navEntryOf,
  queryById,
  type NavSection,
  type SessionsList,
} from '../../../src/app/features/defs';
import { mayView, visibleNav } from '../access';
import { navigate, viewPath } from '../router';
import { useQueryData } from '../rpc/hooks';
import { NAV_ICONS } from './navIcons';
import { toggleSidebar } from './layout';
import { useSandboxState } from './StatusPill';

const SESSIONS = queryById('sessions.list');
const HEALTH = queryById('health.last');
const UPDATES = queryById('updates.status');

interface Count {
  readonly n: number;
  readonly tone: 'ok' | 'warn';
  readonly label: string;
}

/** Running sessions: the count beside the entry that opens `sessions`. */
function useSessionsCount(on: boolean): Count | undefined {
  const data = useQueryData(SESSIONS!, {}).data as SessionsList | undefined;
  const n = on ? (data?.sessions ?? []).filter((s) => s.phase === 'running').length : 0;
  return n > 0 ? { n, tone: 'ok', label: n + ' running' } : undefined;
}

/** Problems that need the owner: health problems and a newer version. Read from what is stored: no check, no network. */
function useAttentionCount(on: boolean): Count | undefined {
  const health = useQueryData(HEALTH!, {}, on).data as { last: { summary: { needsYou: number } } | null } | undefined;
  const updates = useQueryData(UPDATES!, {}, on).data as { latest?: string | null; version: string } | undefined;
  const n = (health?.last?.summary.needsYou ?? 0) + (updates?.latest && updates.latest !== updates.version ? 1 : 0);
  return on && n > 0 ? { n, tone: 'warn', label: n + (n === 1 ? ' thing needs you' : ' things need you') } : undefined;
}

/** The entries of the overview's "Needs attention" list, built from the status the header already follows. */
function useOverviewCount(): Count | undefined {
  const { status } = useSandboxState();
  if (!status) return undefined;
  const n = attentionItems(status).length;
  return n > 0 ? { n, tone: 'warn', label: n + (n === 1 ? ' thing needs you' : ' things need you') } : undefined;
}

function NavItem({
  section,
  active,
  count,
  collapsed,
}: {
  readonly section: NavSection;
  readonly active: boolean;
  readonly count?: Count;
  readonly collapsed: boolean;
}) {
  const Picture = NAV_ICONS[section.label] ?? NAV_ICONS.Settings;
  const view = section.view as string;
  const link = (
    <a
      href={viewPath(view)}
      className="nav-item"
      data-active={active || undefined}
      aria-current={active ? 'page' : undefined}
      aria-label={collapsed ? section.label + (count ? ', ' + count.label : '') : undefined}
      onClick={(e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        navigate(viewPath(view));
      }}
    >
      <Picture size={17} stroke={1.7} className="nav-item-icon" aria-hidden="true" />
      <span className="nav-item-label">{section.label}</span>
      {count && (
        <span className="nav-count" data-tone={count.tone} aria-label={count.label}>
          {count.n}
        </span>
      )}
    </a>
  );
  return collapsed ? (
    <Tooltip label={section.label} position="right">
      {link}
    </Tooltip>
  ) : (
    link
  );
}

export function Sidebar({ active, collapsed }: { readonly active?: string; readonly collapsed: boolean }) {
  const nav = visibleNav();
  const current = active ? navEntryOf(nav, active) : undefined;
  const wantsSessions = nav.some((n) => n.view === 'sessions');
  const sessions = useSessionsCount(wantsSessions);
  // Only an owner reads health and updates: the count is for the entry whose tabs hold them.
  const holdsHealth = (n: NavSection): boolean =>
    Boolean(n.tabs?.some((t) => t.view === 'health')) && mayView('health');
  const attention = useAttentionCount(nav.some(holdsHealth));
  const overview = useOverviewCount();
  const countOf = (section: NavSection): Count | undefined => {
    if (section.view === 'sandbox') return overview;
    if (section.view === 'sessions') return sessions;
    return holdsHealth(section) ? attention : undefined;
  };
  return (
    <nav className="sidebar" aria-label="Pages" data-collapsed={collapsed || undefined}>
      {nav.map((section) => (
        <Fragment key={section.label}>
          {section.separated && <div className="nav-separator" role="separator" />}
          <NavItem section={section} active={current === section} count={countOf(section)} collapsed={collapsed} />
        </Fragment>
      ))}
      <div className="sidebar-foot">
        <Tooltip label={(collapsed ? 'Widen' : 'Narrow') + ' the sidebar ([)'} position="right">
          <ActionIcon
            aria-label={collapsed ? 'Widen the sidebar' : 'Narrow the sidebar'}
            onClick={() => toggleSidebar(collapsed)}
          >
            {collapsed ? <IconLayoutSidebarLeftExpand size={17} /> : <IconLayoutSidebarLeftCollapse size={17} />}
          </ActionIcon>
        </Tooltip>
      </div>
    </nav>
  );
}
