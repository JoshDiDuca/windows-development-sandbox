// A view's Page drawn for the web, the same Page the menu and the CLI show (docs/design/web-ui-standard.md): a header
// (title, one short line, the page's actions with the one primary), the notice, then each section: facts as rows, items
// as rows, cards or a table, notes, actions. Long words sit behind a "?", an item's extra lines behind "Show more",
// rarely needed items behind "Show N advanced". Sections marked `pane: 'side'` make a second column. Pages whose
// sections are categories (settings) go to CategoryPage.
import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Group,
  Popover,
  Progress,
  ScrollArea,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  UnstyledButton,
} from '@mantine/core';
import { IconAlertTriangle, IconChevronDown, IconChevronRight, IconSearch } from '@tabler/icons-react';
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  pageHasContent,
  type Action,
  type Detail,
  type Fact,
  type Item,
  type Note,
  type Page,
  type Section,
} from '../../../src/app/kernel/index';
import { ActionButton, ActionIconButton, ActionMenu, offered, useAct } from './actions';
import type { CategoryExtra } from './CategoryPage';
import { ItemIcon } from './icons';
import { EmptyState, PageSkeleton } from './states';
import { toneColor } from './tones';

// In-place controls (numbers, lists, forms) are a chunk of their own: a page of buttons never loads them.
const InlineField = lazy(() => import('./InlineField').then((m) => ({ default: m.InlineField })));
// Settings-style pages (categories, with their in-place controls) load as a chunk of their own.
const CategoryPage = lazy(() => import('./CategoryPage').then((m) => ({ default: m.CategoryPage })));

/** Pages with more items than this get a search box. */
const SEARCH_FROM = 12;
/** Sections with more rows than this are drawn a window at a time (the rest follow as the end scrolls into view). */
const WINDOW = 200;

/**
 * Does the item's hint add anything? The menu shows states as a hint ("in the sandbox · default"); the web shows them
 * as badges, so a hint made only of the badges' words is left out.
 */
export function hintShown(item: Item): boolean {
  const hint = item.webHint ?? item.hint;
  if (!hint) return false;
  const badges = new Set((item.badges ?? []).map((b) => b.text.toLowerCase()));
  if (!badges.size) return true;
  return !badges.has(hint.trim().toLowerCase());
}

/** The one line under an item's label: its short words, else the hint when it adds anything. */
export function lineOf(item: Item): string | undefined {
  if (item.short) return item.short;
  return hintShown(item) ? (item.webHint ?? item.hint) : undefined;
}

/** A page drawn inside another page (Settings > VPN): its header is a heading of that page, not a second title. */
export const EmbeddedContext = createContext(false);

interface PageHeaderProps {
  readonly title: string;
  /** One dim line under the title (`Page.short`). */
  readonly short?: string;
  readonly toolbar?: ReactNode;
  readonly actions?: readonly Action[];
}

export function PageHeader({ title, short, toolbar, actions = [] }: PageHeaderProps) {
  const embedded = useContext(EmbeddedContext);
  const shown = actions.filter(offered);
  return (
    <header className={embedded ? 'page-header embedded' : 'page-header'}>
      <Box className="page-heading">
        <Title order={embedded ? 2 : 1}>{title}</Title>
        {short && (
          <Text c="dimmed" size="sm" mt={4} maw={720}>
            {short}
          </Text>
        )}
      </Box>
      {(toolbar || shown.length > 0) && (
        <Group gap="xs" className="page-toolbar">
          {toolbar}
          {shown.map((a, i) => (
            <ActionButton key={i} action={a} primary={a.primary === true} />
          ))}
        </Group>
      )}
    </header>
  );
}

export function NoticeBar({ note }: { readonly note: Note }) {
  // Only a warning is a bar; an info notice is the page's short line.
  if (note.tone !== 'warn' && note.tone !== 'danger') return null;
  return (
    <Alert
      color={toneColor(note.tone) ?? 'gray'}
      p="sm"
      icon={<IconAlertTriangle size={18} />}
      styles={{ message: { fontSize: 'var(--mantine-font-size-sm)' } }}
    >
      {note.text}
    </Alert>
  );
}

/** A small "?" that opens the long words (an item's description, its name in files, its limits). */
export function HelpPopover({
  label,
  description,
  code,
  lines = [],
}: {
  readonly label: string;
  readonly description?: string;
  readonly code?: string;
  readonly lines?: readonly string[];
}) {
  if (!description && !code && !lines.length) return null;
  return (
    // The click stops here: a "?" on a card or row that opens something must not open it.
    <span
      className="help-wrap"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === 'Enter' && e.stopPropagation()}
    >
      <Popover width={340} position="bottom-start" withArrow shadow="md" withinPortal trapFocus={false}>
        <Popover.Target>
          <UnstyledButton className="help-button" aria-label={'About ' + label} onClick={(e) => e.stopPropagation()}>
            ?
          </UnstyledButton>
        </Popover.Target>
        <Popover.Dropdown>
          <Stack gap={6}>
            {code && (
              <Text size="xs" ff="monospace" fw={700}>
                {code}
              </Text>
            )}
            {description && <Text size="sm">{description}</Text>}
            {lines.map((d, i) => (
              <Text key={i} size="xs" c="dimmed" ff="monospace" style={{ whiteSpace: 'pre-wrap' }}>
                {d}
              </Text>
            ))}
          </Stack>
        </Popover.Dropdown>
      </Popover>
    </span>
  );
}

function FactRow({ fact }: { readonly fact: Fact }) {
  const color = toneColor(fact.tone);
  const value = fact.valueKind === 'sentence' ? fact.value.charAt(0).toUpperCase() + fact.value.slice(1) : fact.value;
  return (
    <div className="fact-row">
      <div className="fact-label">
        <span>{fact.label}</span>
        <HelpPopover label={fact.label} description={fact.description} />
        {fact.short && <span className="fact-short">{fact.short}</span>}
      </div>
      <div className="fact-value">
        {color && (
          <span
            className="status-dot"
            aria-hidden="true"
            style={{ ['--dot' as string]: `var(--mantine-color-${color}-6)` }}
          />
        )}
        <span className={fact.valueKind === 'machine' ? 'machine' : undefined} data-words="data">
          {value}
        </span>
      </div>
      {fact.meter && (
        <Progress
          className="fact-meter"
          size={5}
          radius="xl"
          value={Math.min(100, (fact.meter.value / Math.max(1, fact.meter.max)) * 100)}
          color={color ?? 'indigo'}
          aria-label={fact.label}
        />
      )}
      {fact.webDetails ? (
        <dl className="details fact-details">
          {fact.webDetails.map((d, i) => (
            <DetailLine key={i} line={d} />
          ))}
        </dl>
      ) : (
        fact.details?.map((d, i) => (
          <Text key={i} size="xs" c="dimmed" className="fact-details" data-words="data">
            {d}
          </Text>
        ))
      )}
    </div>
  );
}

/** Facts: label on the left, value on the right, one row each. */
export function Facts({ facts }: { readonly facts: readonly Fact[] }) {
  return (
    <div className="facts-card">
      {facts.map((f) => (
        <FactRow key={f.id} fact={f} />
      ))}
    </div>
  );
}

/** Two texts say the same thing (case and surrounding spaces ignored). */
function same(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

type DetailLineData = string | Detail;

/** An item's extra lines as the web shows them (behind "Show more"): lines that repeat the hint are left out. */
export function linesShown(item: Item): { readonly description?: string; readonly details: readonly DetailLineData[] } {
  const line = lineOf(item);
  return {
    description: item.description && !same(item.description, line) ? item.description : undefined,
    details: item.webDetails ?? (item.details ?? []).filter((d) => !same(d, line) && !same(d, item.description)),
  };
}

/** One detail line, labelled only when the feature supplied structured meaning. */
function DetailLine({ line }: { readonly line: DetailLineData }) {
  if (typeof line === 'string')
    return (
      <dd className="detail-plain" data-words="data">
        {line}
      </dd>
    );
  if (!line.label)
    return (
      <dd className={line.code ? 'detail-plain machine' : 'detail-plain'} data-words="data">
        {line.value}
      </dd>
    );
  return (
    <>
      <dt>{line.label}</dt>
      <dd className={line.code ? 'machine' : undefined} data-words="data">
        {line.value}
      </dd>
    </>
  );
}

/** An item's extra lines (shown once its row is expanded). */
export function Details({ lines }: { readonly lines: readonly DetailLineData[] }) {
  if (!lines.length) return null;
  return (
    <dl className="details">
      {lines.map((d, i) => (
        <DetailLine key={i} line={d} />
      ))}
    </dl>
  );
}

/** "Show more" / "Show less" under a row that has extra lines. */
function MoreToggle({ open, onToggle }: { readonly open: boolean; readonly onToggle: () => void }) {
  return (
    <UnstyledButton
      className="more-toggle"
      aria-expanded={open}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
      {open ? 'Show less' : 'Show more'}
    </UnstyledButton>
  );
}

export function Badges({ item }: { readonly item: Item }) {
  return (
    <>
      {item.badges?.map((b) => (
        <Badge key={b.text} size="sm" color={toneColor(b.tone) ?? 'gray'}>
          {b.text}
        </Badge>
      ))}
    </>
  );
}

/** The "this folder" mark of the item a page is about. */
function MarkedBadge() {
  return (
    <Badge size="sm" variant="outline" color="indigo">
      This folder
    </Badge>
  );
}

/** An item's status as a coloured dot before its label (muted items keep a dimmed label instead). */
function ToneDot({ tone }: { readonly tone: Item['tone'] }) {
  const color = tone && tone !== 'muted' ? toneColor(tone) : undefined;
  if (!color) return null;
  return (
    <span
      className="status-dot"
      aria-hidden="true"
      style={{ ['--dot' as string]: `var(--mantine-color-${color}-6)` }}
    />
  );
}

/** A detail line as plain text (for a popover). */
function lineText(d: DetailLineData): string {
  return typeof d === 'string' ? d : (d.label ? d.label + ': ' : '') + d.value;
}

/**
 * The words of one item, the same on every page: [dot] label, badges and a "?" for the long words, then the one line
 * (`short`, else the hint). `detailsInHelp` puts the details behind the "?" too (settings have no row to expand).
 */
export function RowLabel({ item, detailsInHelp = false }: { readonly item: Item; readonly detailsInHelp?: boolean }) {
  const { description, details } = linesShown(item);
  const line = lineOf(item);
  return (
    <>
      <Group gap={8} wrap="wrap" className="item-title">
        {item.tone !== 'muted' && <ToneDot tone={item.tone} />}
        <Text fw={600} size="sm" c={item.tone === 'muted' ? 'dimmed' : undefined} style={{ overflowWrap: 'anywhere' }}>
          {item.label}
        </Text>
        {item.marked && <MarkedBadge />}
        <Badges item={item} />
        <HelpPopover
          label={item.label}
          description={description}
          code={item.code}
          lines={detailsInHelp ? details.map(lineText) : []}
        />
      </Group>
      {line && (
        <Text size="sm" c="dimmed" mt={2} style={{ overflowWrap: 'anywhere' }}>
          {line}
        </Text>
      )}
    </>
  );
}

/** The item's main action when the web can do it and the item is usable. */
function primaryOf(item: Item): Action | undefined {
  return offered(item.primary) && !item.disabled ? item.primary : undefined;
}

/** An item's main action: its control in place when it changes one value (a switch, a choice), else a button. */
function PrimaryControl({
  action,
  hint,
  light,
}: {
  readonly action: Action;
  readonly hint?: string;
  readonly light?: boolean;
}) {
  if (action.kind === 'operation' && action.inline)
    return (
      <Box miw={160} maw={300} onClick={(e) => e.stopPropagation()}>
        <Suspense fallback={null}>
          <InlineField action={action} summary={hint} />
        </Suspense>
      </Box>
    );
  return <ActionButton action={action} size="xs" variant={light ? 'light' : 'default'} />;
}

/** Two actions that do the same thing (the same operation and input, or the same place). */
function sameAction(a: Action, b: Action): boolean {
  if (a.kind === 'operation' && b.kind === 'operation')
    return a.op === b.op && JSON.stringify(a.input) === JSON.stringify(b.input);
  if (a.kind === 'link' && b.kind === 'link') return JSON.stringify(a.target) === JSON.stringify(b.target);
  return false;
}

/** An item's other actions, without the one its main button already does. */
function othersThan(actions: readonly Action[] | undefined, primary: Action | undefined): Action[] {
  return (actions ?? []).filter((a) => !primary || !sameAction(a, primary));
}

/** Secondary actions: one or two as icon buttons, more behind "…". */
export function SecondaryActions({ actions }: { readonly actions: readonly Action[] }) {
  const shown = actions.filter(offered);
  if (shown.length > 2) return <ActionMenu actions={shown} />;
  return (
    <>
      {shown.map((a, i) => (
        <ActionIconButton key={i} action={a} />
      ))}
    </>
  );
}

function ItemRow({ item }: { readonly item: Item }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const primary = primaryOf(item);
  const clickable = primary?.kind === 'link';
  const { details } = linesShown(item);
  const others = othersThan(item.actions, primary);
  return (
    <div
      className={'item-row' + (clickable ? ' clickable' : '')}
      tabIndex={clickable ? 0 : undefined}
      role={clickable ? 'button' : undefined}
      onClick={clickable ? () => void act(primary) : undefined}
      onKeyDown={clickable ? (e) => e.key === 'Enter' && void act(primary) : undefined}
      data-disabled={item.disabled ? true : undefined}
      title={item.disabled}
    >
      <Group gap="sm" wrap="nowrap" align="flex-start" className="item-main">
        {item.icon && <ItemIcon name={item.icon} size={32} />}
        <Box style={{ minWidth: 0, flex: 1 }}>
          <RowLabel item={item} />
          {details.length > 0 && <MoreToggle open={open} onToggle={() => setOpen(!open)} />}
          {open && <Details lines={details} />}
        </Box>
      </Group>
      {(others.length > 0 || primary) && (
        <Group gap={6} wrap="nowrap" className="row-actions">
          <SecondaryActions actions={others} />
          {primary && <PrimaryControl action={primary} hint={item.webHint ?? item.hint} light={clickable} />}
        </Group>
      )}
    </div>
  );
}

/**
 * An item that only does something ("Save this PC's login..."): no state, no details, no icon. Its description (what
 * the action does) is kept as the card's tooltip rather than shown.
 */
function isAddItem(item: Item): boolean {
  return !!primaryOf(item) && !item.hint && !item.details?.length && !item.badges?.length && !item.marked && !item.icon;
}

function ItemCard({ item }: { readonly item: Item }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const primary = primaryOf(item);
  const clickable = primary?.kind === 'link';
  if (primary && isAddItem(item))
    return (
      <Card padding="md" title={item.description} className="add-card">
        <Group justify="center" gap={6}>
          <SecondaryActions actions={othersThan(item.actions, primary)} />
          <PrimaryControl action={primary} light />
        </Group>
      </Card>
    );
  const { description, details } = linesShown(item);
  const line = lineOf(item);
  return (
    <Card
      className={'item-card' + (clickable ? ' clickable' : '')}
      padding="md"
      onClick={clickable ? () => void act(primary) : undefined}
      data-disabled={item.disabled ? true : undefined}
      title={item.disabled}
    >
      <Stack gap="sm" h="100%">
        <Group gap="sm" wrap="nowrap" align="flex-start">
          {item.icon && <ItemIcon name={item.icon} />}
          <Box style={{ minWidth: 0, flex: 1 }}>
            <Group gap={6} wrap="nowrap">
              <Text fw={650} size="sm" style={{ overflowWrap: 'anywhere' }}>
                {item.label}
              </Text>
              <HelpPopover label={item.label} description={description} code={item.code} />
            </Group>
            {line && (
              <Text size="xs" c="dimmed" truncate mt={2}>
                {line}
              </Text>
            )}
            {(item.marked || !!item.badges?.length) && (
              <Group gap={4} mt={6} wrap="wrap">
                {item.marked && <MarkedBadge />}
                <Badges item={item} />
              </Group>
            )}
          </Box>
        </Group>
        {details.length > 0 && (
          <Box>
            <MoreToggle open={open} onToggle={() => setOpen(!open)} />
            {open && <Details lines={details} />}
          </Box>
        )}
        {(primary || item.actions?.length) && (
          <Group justify="flex-end" gap={6} mt="auto" className="card-actions">
            <SecondaryActions actions={othersThan(item.actions, primary)} />
            {primary && <PrimaryControl action={primary} hint={item.webHint ?? item.hint} light />}
          </Group>
        )}
      </Stack>
    </Card>
  );
}

function ItemsTable({ section, items }: { readonly section: Section; readonly items: readonly Item[] }) {
  const columns = section.columns ?? [];
  const withActions = items.some((i) => primaryOf(i) || i.actions?.length);
  return (
    <Table.ScrollContainer minWidth={560}>
      <Table highlightOnHover verticalSpacing={7} horizontalSpacing="md" fz="sm" className="data-table">
        <Table.Thead>
          <Table.Tr>
            {columns.map((c) => (
              <Table.Th key={c.key}>{c.label}</Table.Th>
            ))}
            {withActions && (
              <Table.Th>
                <span className="visually-hidden">Actions</span>
              </Table.Th>
            )}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody data-words="data">
          {items.map((item) => {
            const primary = primaryOf(item);
            return (
              <Table.Tr key={item.id} data-disabled={item.disabled ? true : undefined} title={item.disabled}>
                {columns.map((c) => (
                  <Table.Td key={c.key}>{item.cells?.[c.key] ?? ''}</Table.Td>
                ))}
                {withActions && (
                  <Table.Td ta="right" className="row-actions-cell">
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <SecondaryActions actions={othersThan(item.actions, primary)} />
                      {primary && <ActionButton action={primary} size="compact-sm" variant="subtle" />}
                    </Group>
                  </Table.Td>
                )}
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

/** Items under their group headings ("This folder's project"). */
export function ItemList({
  items,
  render = (i) => <ItemRow key={i.id} item={i} />,
}: {
  readonly items: readonly Item[];
  readonly render?: (item: Item) => ReactNode;
}) {
  const out: ReactNode[] = [];
  let group: string | undefined;
  for (const item of items) {
    if (item.group && item.group !== group)
      out.push(
        <div key={'g:' + item.group} className="group-heading">
          {item.group}
        </div>,
      );
    group = item.group;
    out.push(render(item));
  }
  return <>{out}</>;
}

/**
 * The items of a section with its advanced ones folded behind "Show N advanced" (a search shows them all). `children`
 * draws the visible items.
 */
export function AdvancedFold({
  items,
  searching,
  children,
}: {
  readonly items: readonly Item[];
  readonly searching: boolean;
  readonly children: (items: readonly Item[]) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const advanced = items.filter((i) => i.advanced);
  if (!advanced.length || searching || open) return <>{children(items)}</>;
  return (
    <>
      {children(items.filter((i) => !i.advanced))}
      <UnstyledButton className="advanced-toggle" onClick={() => setOpen(true)}>
        <IconChevronRight size={12} />
        {'Show ' + advanced.length + ' advanced'}
      </UnstyledButton>
    </>
  );
}

/** The section's title with its count or summary, the "?" for its description, and its actions. */
function SectionHeader({ section, more = [] }: { readonly section: Section; readonly more?: readonly Action[] }) {
  const actions = [...(section.actions ?? []).filter(offered), ...more];
  if (!section.title && !section.summary && !section.description && !section.short && !actions.length) return null;
  const count = section.items && section.items.length > 1 ? String(section.items.length) : undefined;
  return (
    <div className="section-header">
      <Box style={{ minWidth: 0, flex: '1 1 260px' }}>
        <Group gap={8} wrap="wrap" align="center">
          {section.title && <h3 className="section-title">{section.title}</h3>}
          {(section.summary ?? count) && <span className="section-count">{section.summary ?? count}</span>}
          <HelpPopover label={section.title ?? 'this section'} description={section.description} />
        </Group>
        {section.short && (
          <Text size="xs" c="dimmed" mt={2}>
            {section.short}
          </Text>
        )}
      </Box>
      {actions.length > 0 && (
        <Group gap="xs">
          {actions.map((a, i) => (
            <ActionButton key={i} action={a} primary={a.primary === true} size="xs" />
          ))}
        </Group>
      )}
    </div>
  );
}

function SectionNotes({ notes }: { readonly notes: readonly Note[] }) {
  // Marked items carry a "this folder" badge here, so the "* = …" legend of the text surfaces is left out.
  const shown = notes.filter((n) => (n.only === undefined || n.only === 'web') && !n.legend);
  if (!shown.length) return null;
  // Warnings are read together in one box (the worst tone colours it); other notes stay quiet lines under the card.
  const warnings = shown.filter((n) => n.tone === 'warn' || n.tone === 'danger');
  const quiet = shown.filter((n) => !warnings.includes(n));
  return (
    <Stack gap="xs">
      {warnings.length > 0 && (
        <Alert
          color={warnings.some((n) => n.tone === 'danger') ? 'red' : 'yellow'}
          p="sm"
          icon={<IconAlertTriangle size={18} />}
        >
          <Stack gap={4}>
            {warnings.map((n, i) => (
              <Text key={i} size="sm">
                {n.text}
              </Text>
            ))}
          </Stack>
        </Alert>
      )}
      {quiet.length > 0 && (
        <Stack gap={2} className="section-notes">
          {quiet.map((n, i) => (
            <Text key={i} size="xs" c={toneColor(n.tone) ?? 'dimmed'}>
              {n.text}
            </Text>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

/** Preformatted lines (a log): a monospace box of its own height that keeps its end in view as the lines grow. */
function TextBlock({ lines }: { readonly lines: readonly string[] }) {
  const viewport = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const [following, setFollowing] = useState(true);
  const joined = lines.slice(-2000).join('\n');
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const trackPosition = (): void => {
      followTail.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      setFollowing(followTail.current);
    };
    el.addEventListener('scroll', trackPosition, { passive: true });
    return () => el.removeEventListener('scroll', trackPosition);
  }, []);
  useEffect(() => {
    const el = viewport.current;
    if (el && followTail.current) el.scrollTop = el.scrollHeight;
  }, [joined]);
  return (
    <div className="text-block" data-words="data">
      <ScrollArea h="min(420px, 55vh)" viewportRef={viewport} type="auto">
        <pre>{joined}</pre>
      </ScrollArea>
      {!following && (
        <Button
          className="jump-to-end"
          size="compact-xs"
          variant="default"
          onClick={() => {
            const el = viewport.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          Jump to end
        </Button>
      )}
    </div>
  );
}

/** Watches a marker at the end of a list; `onSeen` runs whenever it comes into view. */
function useEndWatcher(onSeen: () => void, margin: number, again?: unknown): RefObject<HTMLDivElement> {
  const end = useRef<HTMLDivElement>(null);
  const latest = useRef(onSeen);
  latest.current = onSeen;
  useEffect(() => {
    const el = end.current;
    if (!el || typeof IntersectionObserver === 'undefined') return undefined;
    const watcher = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && latest.current(), {
      rootMargin: margin + 'px',
    });
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [margin, again]);
  return end;
}

/** Asks for the next items when the end of the list scrolls into view (and has a button for those who prefer one). */
function LoadMore({ action }: { readonly action: Action }) {
  const act = useAct();
  const busy = useRef(false);
  const load = (): void => {
    if (busy.current) return;
    busy.current = true;
    void act(action).finally(() => {
      busy.current = false;
    });
  };
  const end = useEndWatcher(load, 200);
  return (
    <div ref={end} className="load-more">
      <Button size="compact-sm" variant="default" onClick={load}>
        {action.label || 'Load more'}
      </Button>
    </div>
  );
}

/** More rows than a window: the first ones, then the rest as the end comes into view. */
function Windowed({
  items,
  render,
}: {
  readonly items: readonly Item[];
  readonly render: (items: readonly Item[]) => ReactNode;
}) {
  const [shown, setShown] = useState(WINDOW);
  const end = useEndWatcher(() => setShown((n) => n + WINDOW), 400, shown);
  return (
    <>
      {render(items.slice(0, shown))}
      {shown < items.length && <div ref={end} style={{ height: 1 }} />}
    </>
  );
}

export function SectionBlock({
  section,
  searching = false,
}: {
  readonly section: Section;
  readonly searching?: boolean;
}) {
  const items = section.items ?? [];
  const facts = section.facts ?? [];
  const actions = (section.actions ?? []).filter(offered);
  const text = section.text ?? [];
  if (!facts.length && !items.length && !actions.length && !section.summary && !text.length) return null;
  const table = section.columns && section.columnsOn !== 'cli';
  // In a card grid, items that only do something ("Save this PC's login…") are buttons in the header, not cards.
  const adds = section.cards ? items.filter(isAddItem) : [];
  const addActions = adds.flatMap((i) => {
    const a = primaryOf(i);
    return a ? [a] : [];
  });
  const draw = (visible: readonly Item[]): ReactNode => {
    const shown = adds.length ? visible.filter((i) => !adds.includes(i)) : visible;
    if (!shown.length) return null;
    if (section.cards)
      return (
        <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="md">
          {shown.map((i) => (
            <ItemCard key={i.id} item={i} />
          ))}
        </SimpleGrid>
      );
    return (
      <Card className="list-card">
        {table ? <ItemsTable section={section} items={shown} /> : <ItemList items={shown} />}
      </Card>
    );
  };
  return (
    <section className="page-section" data-pane={section.pane}>
      <Stack gap="xs">
        <SectionHeader section={section} more={addActions} />
        {facts.length > 0 && (
          <Card padding={0}>
            <Facts facts={facts} />
          </Card>
        )}
        {text.length > 0 && <TextBlock lines={text} />}
        {items.length > 0 && (
          <AdvancedFold items={items} searching={searching}>
            {(visible) => (visible.length > WINDOW ? <Windowed items={visible} render={draw} /> : draw(visible))}
          </AdvancedFold>
        )}
        {section.more && offered(section.more) && <LoadMore action={section.more} />}
        <SectionNotes notes={section.notes ?? []} />
      </Stack>
    </section>
  );
}

/** The page with only the items whose words contain `text` (sections without a match are left out). */
export function filtered(page: Page, text: string): Page {
  const words = text.trim().toLowerCase();
  if (!words) return page;
  const hit = (i: Item): boolean =>
    [i.label, i.hint, i.short, i.description, i.keywords, i.group, i.code].some((w) =>
      w?.toLowerCase().includes(words),
    );
  return {
    ...page,
    sections: page.sections
      .map((s) => ({ ...s, facts: [], actions: [], items: (s.items ?? []).filter(hit) }))
      .filter((s) => s.items.length > 0 || (s.text?.length ?? 0) > 0),
  };
}

interface PageViewProps {
  readonly page: Page;
  /** Controls beside the page's actions (a view's tabs). */
  readonly toolbar?: ReactNode;
  /** More categories for a page with categories (other views drawn in its place: Settings > VPN). */
  readonly extras?: readonly CategoryExtra[];
  /** Drawn after the header: what failed to load (an error row per query). */
  readonly problems?: ReactNode;
}

export function PageView({ page, toolbar, extras, problems }: PageViewProps) {
  if (page.categories)
    return (
      <Suspense fallback={<PageSkeleton />}>
        <CategoryPage page={page} toolbar={toolbar} extras={extras} />
      </Suspense>
    );
  return <PlainPage page={page} toolbar={toolbar} problems={problems} />;
}

/**
 * Side sections go left when they are what you pick from (they hold the items and the rest holds none: history, logs),
 * right when the page's lists are its main part (an overview).
 */
export function sideOnLeft(sections: readonly Section[]): boolean {
  const side = sections.filter((s) => s.pane === 'side');
  const main = sections.filter((s) => s.pane !== 'side');
  return side.some((s) => (s.items?.length ?? 0) > 0) && !main.some((s) => (s.items?.length ?? 0) > 0);
}

function PlainPage({ page, toolbar, problems }: Omit<PageViewProps, 'extras'>) {
  const act = useAct();
  const [search, setSearch] = useState('');
  const count = useMemo(() => page.sections.reduce((n, s) => n + (s.items?.length ?? 0), 0), [page]);
  const shown = useMemo(() => filtered(page, search), [page, search]);
  const empty = page.empty;
  const emptyAction = offered(empty?.action) ? empty?.action : undefined;
  const searching = search.trim() !== '';
  const column = (list: readonly Section[], cls: string): ReactNode => (
    <div key={cls} className={cls}>
      {list.map((s) => (
        <SectionBlock key={s.id} section={s} searching={searching} />
      ))}
    </div>
  );
  const side = shown.sections.filter((s) => s.pane === 'side');
  const main = shown.sections.filter((s) => s.pane !== 'side');
  const left = sideOnLeft(page.sections);
  const body: ReactNode = side.length ? (
    <div className={'pane-layout' + (left ? ' side-left' : '')}>
      {left
        ? [column(side, 'pane-side'), column(main, 'pane-main')]
        : [column(main, 'pane-main'), column(side, 'pane-side')]}
    </div>
  ) : (
    <div className="page-sections">
      {main.map((s) => (
        <SectionBlock key={s.id} section={s} searching={searching} />
      ))}
    </div>
  );
  return (
    <Stack gap="lg">
      <PageHeader title={page.title} short={page.short} toolbar={toolbar} actions={page.actions} />
      {page.notice && <NoticeBar note={page.notice} />}
      {problems}
      {count > SEARCH_FROM && (
        <TextInput
          leftSection={<IconSearch size={16} />}
          placeholder={'Search ' + page.title.toLowerCase()}
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          aria-label={'Search ' + page.title.toLowerCase()}
          maw={420}
        />
      )}
      {!pageHasContent(page) && empty ? (
        <EmptyState
          title={empty.title}
          text={empty.text}
          action={
            emptyAction && (
              <Button mt="xs" onClick={() => void act(emptyAction)}>
                {emptyAction.label}
              </Button>
            )
          }
        />
      ) : shown.sections.length ? (
        body
      ) : (
        <EmptyState icon={IconSearch} title="No results" text={'Nothing on this page matches “' + search + '”.'} />
      )}
    </Stack>
  );
}
