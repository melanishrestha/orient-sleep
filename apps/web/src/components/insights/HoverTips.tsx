import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { clamp } from './chartMath';

export interface Tip {
  head: string;
  note?: string;
  rows?: Array<{ label: string; value: string; color?: string }>;
}

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.floor(el.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const readTip = ({ head, note, rows = [] }: Tip) =>
  [note ? `${head}, ${note}` : head, ...rows.map((r) => `${r.label} ${r.value}`)].join('. ');

/** Keep the current reading steady while a mouse crosses the gap to its tip. */
export function useTooltip<T>(active: boolean, update: (next: T | null) => void) {
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        cancel();
        update(null);
      }
    };
    if (active) document.addEventListener('keydown', escape);
    return () => {
      cancel();
      document.removeEventListener('keydown', escape);
    };
  }, [active, update]);
  return {
    move(event: ReactPointerEvent, next: T | null) {
      cancel();
      if ((event.target as Element).closest('.ix-tip')) return;
      if (active && event.pointerType === 'mouse' && event.type === 'pointermove') {
        timer.current = window.setTimeout(() => update(next), 100);
      } else update(next);
    },
    close() { cancel(); update(null); },
  };
}

/** One tooltip for every mark carrying `data-tip`: hover, tap, or focus the chart and use the arrow keys. */
export function HoverTips({ label, tips, stops = Object.keys(tips), columns = 1, className = '', children }: {
  label: string;
  tips: Record<string, Tip>;
  /** Marks the arrow keys visit, in order. */
  stops?: string[];
  /** Marks per row, so up and down move by a row in a grid. */
  columns?: number;
  className?: string;
  children: (active: string | null) => ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ key: string; x: number; y: number } | null>(null);
  const tooltip = useTooltip(!!at, setAt);
  const tip = at ? tips[at.key] : undefined;
  const active = tip && at ? at.key : null;

  useLayoutEffect(() => {
    const el = box.current;
    const outer = frame.current;
    if (!el || !outer || !at) return;
    const [w, h] = [el.offsetWidth, el.offsetHeight];
    const right = at.x + 14 + w <= outer.clientWidth;
    el.style.left = `${clamp(right ? at.x + 14 : at.x - 14 - w, 0, Math.max(0, outer.clientWidth - w))}px`;
    el.style.top = `${at.y - h - 12 >= 0 ? at.y - h - 12 : clamp(at.y + 16, 0, Math.max(0, outer.clientHeight - h))}px`;
  });

  // A tap elsewhere puts the tip away on touch screens.
  useEffect(() => {
    if (!active) return;
    const away = (e: PointerEvent) => { if (!frame.current?.contains(e.target as Node)) setAt(null); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [active]);

  const point = (e: ReactPointerEvent) => {
    // A touch keeps its first target, so look up what is under the finger now.
    const key = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-tip]')?.getAttribute('data-tip');
    const origin = frame.current!.getBoundingClientRect();
    tooltip.move(e, key ? { key, x: e.clientX - origin.left, y: e.clientY - origin.top } : null);
  };
  const visit = (key: string | undefined) => {
    const mark = key && frame.current?.querySelector(`[data-tip="${CSS.escape(key)}"]`);
    if (!mark) return;
    const origin = frame.current!.getBoundingClientRect();
    const r = mark.getBoundingClientRect();
    setAt({ key, x: r.left + r.width / 2 - origin.left, y: r.top + Math.min(r.height / 2, 24) - origin.top });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape') return setAt(null);
    const now = active ? stops.indexOf(active) : -1;
    const next = {
      ArrowLeft: now - 1,
      ArrowRight: now + 1,
      ArrowUp: now - columns,
      ArrowDown: now + columns,
      Home: 0,
      End: stops.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (now < 0) visit(stops[0]);
    else if (next >= 0 && next < stops.length) visit(stops[next]);
  };

  return (
    <div
      ref={frame}
      className={`ix-hover ${className}`}
      role="group"
      aria-label={`${label}. Use arrow keys to explore, Home and End to jump, Escape to dismiss.`}
      tabIndex={0}
      onPointerDown={point}
      onPointerMove={point}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') tooltip.close(); }}
      onPointerCancel={tooltip.close}
      onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) visit(stops[0]); }}
      onBlur={() => setAt(null)}
      onKeyDown={onKeyDown}
    >
      {children(active)}
      <output className="ci-sr-only" aria-live="polite">{tip && readTip(tip)}</output>
      {tip && (
        <div ref={box} className="ix-tip" aria-hidden="true">
          <span className="ix-tip-head">{tip.head}{tip.note && <em>{tip.note}</em>}</span>
          {tip.rows?.map((r) => (
            <span key={r.label} className="ix-tip-row">
              <i style={{ background: r.color }} />{r.label}<strong>{r.value}</strong>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
