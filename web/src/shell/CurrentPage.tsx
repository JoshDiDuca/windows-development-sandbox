// The Page of the view that is open, for the parts of the shell that act on it: the palette lists its actions and
// `n` runs its "new" action. It follows the same queries as the page itself (the same cache and subscriptions), so it
// asks the PC for nothing more, and it builds the Page only when asked (the palette opens, a key is pressed).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { viewById } from '../../../src/app/features/defs';
import { viewInputs, type Action, type Page } from '../../../src/app/kernel/index';
import { mayView } from '../access';
import { paramsOf } from '../pages/ViewPage';
import { useQueryData, type QueryData } from '../rpc/hooks';

type PageGetter = () => Page | undefined;

const CurrentPageContext = createContext<PageGetter>(() => undefined);

/** Builds the open page from what its queries hold now; undefined on the terminal, while loading or after a failure. */
export function useCurrentPage(): PageGetter {
  return useContext(CurrentPageContext);
}

/** The actions of the page itself and of its first section (where a page keeps its main ones). */
export function currentActions(page: Page | undefined): readonly Action[] {
  return page ? [...(page.actions ?? []), ...(page.sections[0]?.actions ?? [])] : [];
}

type Def = Parameters<typeof useQueryData>[0];

function Slot({
  name,
  def,
  input,
  results,
}: {
  readonly name: string;
  readonly def: Def;
  readonly input: unknown;
  readonly results: { current: Record<string, QueryData> };
}) {
  const result = useQueryData(def, input);
  useEffect(() => {
    results.current[name] = result;
  });
  return null;
}

function Probe({
  viewId,
  params,
  onViewChange,
}: {
  readonly viewId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly onViewChange: (build: PageGetter) => void;
}) {
  const view = viewById(viewId);
  // Each view starts with empty results, so a name two views share never shows the other's data.
  const results = useRef<Record<string, QueryData>>({});
  const own = useMemo(() => (view ? paramsOf(view, params) : {}), [view, params]);
  useEffect(() => {
    onViewChange(() => {
      if (!view) return undefined;
      const names = Object.keys(view.queries);
      const have = results.current;
      if (!names.every((n) => have[n] && have[n].data !== undefined && !have[n].error)) return undefined;
      return view.build(Object.fromEntries(names.map((n) => [n, have[n].data])) as never, own as never);
    });
  }, [view, own, results, onViewChange]);
  if (!view) return null;
  const inputs = viewInputs(view, own as never) as Record<string, unknown>;
  return (
    <>
      {Object.keys(view.queries).map((n) => (
        <Slot key={n} name={n} def={view.queries[n]} input={inputs[n]} results={results} />
      ))}
    </>
  );
}

/** Follows the open view (none: the terminal) and offers its Page to everything inside. */
export function CurrentPageProvider({
  view,
  params,
  children,
}: {
  readonly view: string | undefined;
  readonly params: Readonly<Record<string, string>>;
  readonly children: ReactNode;
}) {
  const paramKey = JSON.stringify(params);
  const stable = useMemo(() => params, [paramKey]);
  const getter = useRef<PageGetter>(() => undefined);
  const onViewChange = useCallback((build: PageGetter) => {
    getter.current = build;
  }, []);
  const read = useCallback<PageGetter>(() => getter.current(), []);
  const following = view && mayView(view) ? view : undefined;
  useEffect(() => {
    if (!following) getter.current = () => undefined;
  }, [following]);
  return (
    <CurrentPageContext.Provider value={read}>
      {following && <Probe key={following + paramKey} viewId={following} params={stable} onViewChange={onViewChange} />}
      {children}
    </CurrentPageContext.Provider>
  );
}
