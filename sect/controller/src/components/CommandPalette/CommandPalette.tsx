'use client'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { data as sidebarPages } from '@/dashboard/sidebar/data';
import {
  ActivityIcon, NetworksIcon, PlusIcon, ResourcesIcon, SearchIcon, UsersIcon,
} from '@/components/icons/Icons';

type Item = {
  id: string;
  section: 'Pages' | 'Actions' | 'Entities';
  label: string;
  hint?: string;
  href: string;
  icon: React.ReactNode;
};

const SECTION_LABEL: Record<Item['section'], string> = {
  Pages: 'Pages',
  Actions: 'Actions',
  Entities: 'Results',
};

/**
 * Subsequence fuzzy scorer: all query chars must appear in order.
 * Word-start and consecutive matches score higher. Returns the score and
 * the matched character indices (for highlighting), or null on no match.
 */
function fuzzy(query: string, text: string): { score: number; indices: number[] } | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const indices: number[] = [];
  let score = 0;
  let ti = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const found = t.indexOf(q[qi], ti);
    if (found === -1) return null;
    if (found === 0 || t[found - 1] === ' ' || t[found - 1] === '-') score += 8;   // word start
    else if (indices.length && found === indices[indices.length - 1] + 1) score += 5; // consecutive
    else score += 1;
    indices.push(found);
    ti = found + 1;
  }
  return { score: score - t.length * 0.05, indices };
}

function Highlight({ text, indices }: { text: string; indices: number[] }) {
  const set = new Set(indices);
  return (
    <>
      {text.split('').map((ch, i) =>
        set.has(i) ? <span key={i} className="font-semibold text-accent">{ch}</span> : <span key={i}>{ch}</span>
      )}
    </>
  );
}

const STATIC_ITEMS: Item[] = [
  ...sidebarPages.map((p) => ({
    id: `page-${p.link}`,
    section: 'Pages' as const,
    label: p.title,
    href: p.link,
    icon: p.icon,
  })),
  { id: 'page-/monitoring', section: 'Pages', label: 'Monitoring', href: '/monitoring', icon: <ActivityIcon /> },
  { id: 'act-user', section: 'Actions', label: 'New User', hint: 'Invite a user', href: '/users?new=1', icon: <PlusIcon /> },
  { id: 'act-group', section: 'Actions', label: 'New Group', hint: 'Create a group', href: '/groups?new=1', icon: <PlusIcon /> },
  { id: 'act-network', section: 'Actions', label: 'New Network', hint: 'Create a network', href: '/networks?new=1', icon: <PlusIcon /> },
  { id: 'act-connector', section: 'Actions', label: 'New Connector', hint: 'Deploy a connector', href: '/connectors?new=1', icon: <PlusIcon /> },
  { id: 'act-resource', section: 'Actions', label: 'New Resource', hint: 'Add a resource', href: '/resources?new=1', icon: <PlusIcon /> },
  { id: 'act-policy', section: 'Actions', label: 'New Policy', hint: 'Configure a policy', href: '/policies?new=1', icon: <PlusIcon /> },
];

export default function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [entities, setEntities] = useState<Item[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // Close, handing focus back to whatever opened the palette.
  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus && openerRef.current?.isConnected) openerRef.current.focus();
  }, []);

  // Global shortcut. Ignore when another modal is already open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (!open && document.querySelector('.modal-backdrop')) return;
        e.preventDefault();
        if (open) close();
        else setOpen(true);
      }
      if (e.key === 'Escape' && open) close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  // Listen for the TopBar search button.
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener('open-command-palette', onOpen);
    return () => window.removeEventListener('open-command-palette', onOpen);
  }, []);

  // Fetch searchable entities once per palette open.
  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    setQuery('');
    setSelected(0);
    setTimeout(() => inputRef.current?.focus(), 0);

    (async () => {
      try {
        const [users, networks, resources] = await Promise.all([
          fetch('/api/user').then((r) => (r.ok ? r.json() : { users: [] })),
          fetch('/api/network').then((r) => (r.ok ? r.json() : { networks: [] })),
          fetch('/api/resource').then((r) => (r.ok ? r.json() : { resources: [] })),
        ]);
        setEntities([
          ...(users.users || []).map((u: any) => ({
            id: `u-${u._id}`, section: 'Entities' as const, label: u.name, hint: u.email, href: '/users', icon: <UsersIcon />,
          })),
          ...(networks.networks || []).map((n: any) => ({
            id: `n-${n._id}`, section: 'Entities' as const, label: n.name, hint: `Network · ${n.location}`, href: '/networks', icon: <NetworksIcon />,
          })),
          ...(resources.resources || []).map((r: any) => ({
            id: `r-${r._id}`, section: 'Entities' as const, label: r.name, hint: `Resource · ${r.address}`, href: '/resources', icon: <ResourcesIcon />,
          })),
        ]);
      } catch { /* palette still works with static items */ }
    })();
  }, [open]);

  const results = useMemo(() => {
    const all = [...STATIC_ITEMS, ...entities];
    if (!query.trim()) {
      return STATIC_ITEMS.map((item) => ({ item, indices: [] as number[] }));
    }
    return all
      .map((item) => {
        const m = fuzzy(query.trim(), item.label);
        return m ? { item, score: m.score, indices: m.indices } : null;
      })
      .filter((x): x is { item: Item; score: number; indices: number[] } => x !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
  }, [query, entities]);

  const go = useCallback((item: Item) => {
    close(false);
    router.push(item.href);
  }, [router, close]);

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelected((s) => Math.min(s + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelected((s) => Math.max(s - 1, 0));
    } else if (e.key === 'Enter' && results[selected]) {
      e.preventDefault();
      go(results[selected].item);
    }
  };

  // Keep the selected row in view while arrowing.
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  useEffect(() => { setSelected(0); }, [query]);

  if (!open) return null;

  let lastSection: string | null = null;

  return (
    <div
      className="palette-scrim"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div className="palette-panel" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="flex items-center gap-3 border-b border-line px-5 py-4">
          <SearchIcon size={20} className="shrink-0 text-ink-2" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKey}
            placeholder="Search pages, actions and anything else"
            aria-label="Search pages, actions and anything else"
            className="w-full bg-transparent text-title font-normal text-ink placeholder:text-ink-2 focus:outline-none"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-autocomplete="list"
            aria-activedescendant={results[selected] ? `palette-opt-${selected}` : undefined}
            autoComplete="off"
          />
          <span className="kbd shrink-0" aria-hidden="true">esc</span>
        </div>

        <ul ref={listRef} id="palette-results" role="listbox" aria-label="Results" className="max-h-[50vh] overflow-y-auto p-2">
          {results.length === 0 && (
            <li role="presentation" className="px-3 py-8 text-center text-sm text-ink-2">Nothing matches “{query}”. Try a shorter search.</li>
          )}
          {results.map(({ item, indices }, i) => {
            const showHeader = item.section !== lastSection;
            lastSection = item.section;
            return (
              <React.Fragment key={item.id}>
                {showHeader && (
                  <li role="presentation" className="section-label px-3 pb-1 pt-3">
                    {SECTION_LABEL[item.section]}
                  </li>
                )}
                <li
                  id={`palette-opt-${i}`}
                  data-idx={i}
                  role="option"
                  aria-selected={i === selected}
                  onMouseEnter={() => setSelected(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => go(item)}
                  className={`flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-ink transition-colors ${
                    i === selected ? 'bg-accent-tint shadow-[inset_0_0_0_1px_var(--edge-hot-b)]' : ''
                  }`}
                >
                  <span className={`shrink-0 ${i === selected ? 'text-accent' : 'text-ink-2'}`}>{item.icon}</span>
                  <span className="min-w-0 flex-1 truncate">
                    <Highlight text={item.label} indices={indices} />
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {item.hint && <span className="max-w-[200px] truncate text-secondary text-ink-2">{item.hint}</span>}
                    {i === selected && <span className="kbd" aria-hidden="true">↵</span>}
                  </span>
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
