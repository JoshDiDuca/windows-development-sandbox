// A page whose sections are categories of one long list (settings): the categories down the side with how many are
// changed in each, one category at a time, a search over all of them, and each item as a row with its control in
// place. #<section> opens a category and #item-<id> opens the one holding that item and points it out. xtras are
// more categories drawn by other views (Settings > VPN, GitHub): listed after the page's own, opened with #<id>.
import {
  Badge,
  Box,
  Card,
  Divider,
  Group,
  NavLink,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { IconFileSettings, IconSearch } from '@tabler/icons-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Item, Page, Section } from '../../../src/app/kernel/index';
import { ActionButton, offered } from './actions';
import { InlineField } from './InlineField';
import {
  AdvancedFold,
  EmbeddedContext,
  filtered,
  HelpPopover,
  ItemList,
  PageHeader,
  RowLabel,
  SecondaryActions,
} from './PageView';
import { EmptyState } from './states';

/** A category that is another view, drawn in place of the list (Settings > VPN). */
export interface CategoryExtra {
  readonly id: string;
  readonly label: string;
  readonly node: ReactNode;
}

interface CategoryPageProps {
  readonly page: Page;
  readonly toolbar?: ReactNode;
  readonly extras?: readonly CategoryExtra[];
}

/** The DOM id of an item's row. */
export function itemAnchor(id: string): string {
  return 'item-' + id.replace(/[^A-Za-z0-9_-]/g, '_');
}

function changedCount(section: Section): number {
  return (section.items ?? []).filter((i) => i.badges?.length).length;
}

function CategoryRow({ item, flash }: { readonly item: Item; readonly flash: boolean }) {
  const primary = offered(item.primary) && !item.disabled ? item.primary : undefined;
  const inline = primary?.kind === 'operation' && primary.inline ? primary : undefined;
  const changed = Boolean(item.badges?.length);
  return (
    <div className={'setting-row' + (flash ? ' flash' : '')} id={itemAnchor(item.id)}>
      <Box style={{ minWidth: 0 }} title={item.disabled}>
        <Group gap={6} wrap="nowrap">
          {changed && <span className="modified-dot" title="Changed from the default" aria-label="Changed" />}
          <Box style={{ minWidth: 0 }}>
            <RowLabel item={{ ...item, hint: undefined, webHint: undefined, badges: undefined }} detailsInHelp />
          </Box>
        </Group>
      </Box>
      <Group gap={6} wrap="nowrap" justify="flex-end" align="flex-start">
        <Box style={{ flex: 1, minWidth: 0 }}>
          {inline ? (
            <InlineField action={inline} summary={item.hint} />
          ) : (
            <Group justify="flex-end" gap="sm" wrap="nowrap">
              {(item.webHint ?? item.hint) && (
                <Tooltip label={item.webHint ?? item.hint} openDelay={400} maw={480} multiline>
                  <Text size="sm" c="dimmed" ff="monospace" truncate style={{ minWidth: 0 }}>
                    {item.webHint ?? item.hint}
                  </Text>
                </Tooltip>
              )}
              {primary && (
                <Box style={{ flex: 'none' }}>
                  <ActionButton action={primary} size="xs" />
                </Box>
              )}
            </Group>
          )}
        </Box>
        {(item.actions ?? []).length > 0 && (
          <Box style={{ flex: 'none' }}>
            <SecondaryActions actions={item.actions ?? []} />
          </Box>
        )}
      </Group>
    </div>
  );
}

/** "Editing C:\...\config.json": the file's name in a quiet line, the whole path when pointed at. */
function FileNotice({ text, file }: { readonly text: string; readonly file?: string }) {
  const name = file ? file.split(/[\\/]/).pop() : undefined;
  return (
    <Tooltip label={text} openDelay={300} maw={560} multiline>
      <Group gap={6} wrap="nowrap" mt={-8} style={{ width: 'fit-content', cursor: 'default' }}>
        <IconFileSettings size={15} color="var(--app-muted)" style={{ flex: 'none' }} />
        <Text size="xs" c="dimmed">
          {name ? 'Saved in ' + name : text}
        </Text>
      </Group>
    </Tooltip>
  );
}

/** The section and item an address names (#general, #item-sandbox_memoryMb). */
function fromHash(
  sections: readonly Section[],
  extras: readonly CategoryExtra[] = [],
): { section?: string; item?: string } {
  let hash = location.hash.slice(1);
  try {
    hash = decodeURIComponent(hash);
  } catch {
    // A malformed bookmark should leave the default category selected.
  }
  // A link to one setting: /v/settings?focus=<key> opens its category and flashes its row.
  const focus = new URLSearchParams(location.search).get('focus');
  if (focus) {
    for (const s of sections) {
      const item = s.items?.find((i) => i.id === focus || i.code === focus);
      if (item) return { section: s.id, item: item.id };
    }
  }
  if (hash.startsWith('item-')) {
    for (const s of sections) {
      const item = s.items?.find((i) => itemAnchor(i.id) === hash);
      if (item) return { section: s.id, item: item.id };
    }
  }
  return { section: sections.find((s) => s.id === hash)?.id ?? extras.find((e) => e.id === hash)?.id };
}

export function CategoryPage({ page, toolbar, extras = [] }: CategoryPageProps) {
  const sections = useMemo(() => page.sections.filter((s) => s.items?.length), [page]);
  const [current, setCurrent] = useState<string | undefined>(
    () => fromHash(sections, extras).section ?? sections[0]?.id,
  );
  const [flash, setFlash] = useState<string | undefined>(() => fromHash(sections).item);
  const [search, setSearch] = useState('');

  useEffect(() => {
    const follow = (): void => {
      const at = fromHash(sections, extras);
      if (at.section) setCurrent(at.section);
      if (at.item) {
        setSearch('');
        setFlash(at.item);
      }
    };
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, [sections, extras]);

  useEffect(() => {
    if (!flash) return undefined;
    document.getElementById(itemAnchor(flash))?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const timer = window.setTimeout(() => setFlash(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [flash, current]);

  const extra = extras.find((e) => e.id === current);
  const section = extra ? undefined : (sections.find((s) => s.id === current) ?? sections[0]);
  const results = search.trim() ? filtered({ ...page, sections }, search).sections : null;
  const choose = (id: string): void => {
    setSearch('');
    setCurrent(id);
    history.replaceState(null, '', location.pathname + location.search + '#' + id);
    window.scrollTo({ top: 0 });
  };
  const row = (item: Item): ReactNode => <CategoryRow key={item.id} item={item} flash={flash === item.id} />;

  return (
    <Stack gap="lg">
      <PageHeader title={page.title} short={page.short} toolbar={toolbar} actions={page.actions} />
      {page.notice && <FileNotice text={page.notice.text} file={page.notice.file} />}
      <div className="category-layout">
        <Stack gap="sm" className="category-nav">
          <TextInput
            leftSection={<IconSearch size={16} />}
            placeholder={'Search ' + page.title.toLowerCase()}
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            aria-label={'Search ' + page.title.toLowerCase()}
          />
          <Stack gap={2} visibleFrom="md">
            {sections.map((s) => {
              const changed = changedCount(s);
              return (
                <NavLink
                  key={s.id}
                  label={s.title}
                  active={!results && s.id === section?.id}
                  onClick={() => choose(s.id)}
                  style={{ borderRadius: 'var(--mantine-radius-md)' }}
                  rightSection={
                    changed ? (
                      <Badge size="xs" circle variant="light">
                        {changed}
                      </Badge>
                    ) : null
                  }
                />
              );
            })}
            {extras.length > 0 && <Divider my={6} />}
            {extras.map((e) => (
              <NavLink
                key={e.id}
                label={e.label}
                active={!results && e.id === extra?.id}
                onClick={() => choose(e.id)}
                style={{ borderRadius: 'var(--mantine-radius-md)' }}
              />
            ))}
          </Stack>
          <Box hiddenFrom="md">
            <Select
              aria-label="Category"
              data={[
                ...sections.map((s) => ({ value: s.id, label: s.title ?? s.id })),
                ...extras.map((e) => ({ value: e.id, label: e.label })),
              ]}
              value={extra?.id ?? section?.id ?? null}
              onChange={(id) => id && choose(id)}
              comboboxProps={{ withinPortal: true }}
            />
          </Box>
        </Stack>
        <Stack gap="lg" style={{ minWidth: 0 }}>
          {results ? (
            results.length ? (
              results.map((s) => (
                <Stack key={s.id} gap="xs">
                  <div className="group-label">
                    {s.title} · {s.items?.length ?? 0}
                  </div>
                  <Card className="list-card">
                    <ItemList items={s.items ?? []} render={row} />
                  </Card>
                </Stack>
              ))
            ) : (
              <EmptyState icon={IconSearch} title="No results" text={'Nothing matches “' + search + '”.'} />
            )
          ) : extra ? (
            <EmbeddedContext.Provider value={true}>
              <Box key={extra.id}>{extra.node}</Box>
            </EmbeddedContext.Provider>
          ) : (
            section && (
              <Stack gap="sm">
                <Group gap={8} align="center">
                  <Title order={2}>{section.title}</Title>
                  <HelpPopover label={section.title ?? 'this category'} description={section.description} />
                </Group>
                <Card className="list-card">
                  <AdvancedFold items={section.items ?? []} searching={false}>
                    {(visible) => <ItemList items={visible} render={row} />}
                  </AdvancedFold>
                </Card>
              </Stack>
            )
          )}
        </Stack>
      </div>
    </Stack>
  );
}
