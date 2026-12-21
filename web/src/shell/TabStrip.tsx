// The tabs of a place (Agents: Agents, Environment, Sign-ins), above its page. Which entry holds the open view, and
// its tabs, come from the navigation data; each tab is a view with an address of its own. Parameters named by both
// views (a project's id) are kept when switching.
import { navEntryOf, viewById } from '../../../src/app/features/defs';
import { visibleNav } from '../access';
import { navigate, viewPath } from '../router';

export function TabStrip({
  view,
  params,
}: {
  readonly view: string;
  readonly params: Readonly<Record<string, string>>;
}) {
  const entry = navEntryOf(visibleNav(), view);
  const tabs = entry?.tabs;
  if (!tabs || tabs.length < 2) return null;
  const carried = (to: string): Record<string, string> => {
    const from = (viewById(view)?.params as readonly string[] | undefined) ?? [];
    const wanted = (viewById(to)?.params as readonly string[] | undefined) ?? [];
    return Object.fromEntries(Object.entries(params).filter(([k]) => from.includes(k) && wanted.includes(k)));
  };
  return (
    <div className="tab-strip" role="tablist" aria-label={entry.label}>
      {tabs.map((tab) => {
        const active = tab.view === view;
        return (
          <a
            key={tab.label}
            role="tab"
            aria-selected={active}
            href={viewPath(tab.view as string)}
            className="tab-link"
            data-active={active || undefined}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey) return;
              e.preventDefault();
              navigate(viewPath(tab.view as string, carried(tab.view as string)));
            }}
          >
            {tab.label}
          </a>
        );
      })}
    </div>
  );
}
