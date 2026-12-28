// Minimal popover menu: closes on outside click, Escape, or after a choice.
import { useEffect, useRef, useState, type ReactNode } from 'react';

export type MenuItem = { label: string; onClick?: () => void; danger?: boolean; disabled?: boolean; sub?: MenuItem[]; hint?: string } | 'sep';

export function Menu({ items, trigger, align = 'right' }: { items: MenuItem[]; trigger: (open: () => void, isOpen: boolean) => ReactNode; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  // Submenus expand in place (indented) so nothing opens off the edge of a narrow sidebar.
  const rows = (xs: MenuItem[], level: number) => xs.map((it, i) => it === 'sep' ? <div key={i} className="my-1 border-t border-line" /> : (
    <div key={`${level}-${i}`}>
      <button
        disabled={it.disabled}
        onClick={(e) => { e.stopPropagation(); if (it.sub) { setSub(sub === i ? null : i); return; } setOpen(false); it.onClick?.(); }}
        className={`flex w-full items-center justify-between gap-4 py-1.5 pr-3 text-left hover:bg-sunk disabled:opacity-40 ${level ? 'pl-6' : 'pl-3'} ${it.danger ? 'text-danger-ink' : ''}`}
      >
        <span className="truncate">{it.label}</span>
        {it.sub ? <span className="text-faint">{sub === i ? '▾' : '▸'}</span> : it.hint ? <span className="text-faint text-xs">{it.hint}</span> : null}
      </button>
      {it.sub && sub === i && <div className="max-h-64 overflow-y-auto">{rows(it.sub, level + 1)}</div>}
    </div>
  ));
  const list = (xs: MenuItem[]) => (
    <div className={`absolute top-full z-50 mt-1 max-h-[70vh] min-w-52 overflow-y-auto rounded-lg border border-line bg-panel py-1 shadow-lg ${align === 'right' ? 'right-0' : 'left-0'}`}>
      {rows(xs, 0)}
    </div>
  );
  return (
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()}>
      {trigger(() => { setSub(null); setOpen((o) => !o); }, open)}
      {open && list(items)}
    </div>
  );
}
