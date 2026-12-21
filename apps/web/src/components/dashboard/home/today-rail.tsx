"use client";

// ---------------------------------------------------------------------------
// The right rail: time, weather, today's work, markets and this machine.
//
// Same endpoints as the widgets. A figure that could not be read is left out
// with a short reason; nothing here is estimated or filled in.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronDown, MessageSquare } from "lucide-react";
import { RAIL_MAX, RAIL_MIN, useUiPrefs } from "@/lib/ui-prefs";
import {
  getCrypto,
  getPreferences,
  getSystemSnapshot,
  getWeather,
  listTasks,
  type CryptoQuote,
  type SystemSnapshot,
  type TaskRecord,
  type WeatherNow,
} from "@/lib/api";
import { bucketFor } from "@/components/widgets/tasks-widget";

/** `undefined` while loading, `null` when it could not be read. */
type Loaded<T> = T | null | undefined;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-sys-line py-4">
      <h2 className="mb-2 font-display text-sm font-medium text-sys-text">{title}</h2>
      {children}
    </section>
  );
}

const quiet = "text-xs text-sys-dim";

export function TodayRail({
  children,
  hasConversation = false,
  onShowConversation,
}: {
  /** The live conversation, shown under the readings. Absent: readings only. */
  children?: ReactNode;
  /** A conversation exists but is hidden: offer a way back to it. */
  hasConversation?: boolean;
  onShowConversation?: () => void;
}) {
  const compact = children != null && children !== false;
  const [readingsOpen, setReadingsOpen] = useState(false);
  const width = useUiPrefs((s) => s.railWidth);
  const setRailWidth = useUiPrefs((s) => s.setRailWidth);
  const resetRailWidth = useUiPrefs((s) => s.resetRailWidth);
  const hydrate = useUiPrefs((s) => s.hydrate);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number } | null>(null);

  useEffect(() => hydrate(), [hydrate]);

  const onDragStart = useCallback((e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { pointerId: e.pointerId };
    setDragging(true);
  }, []);
  const onDragMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      // The rail is flush with the right edge, so its width is the distance
      // from the pointer to that edge. Never take more than ~45% of the screen.
      const next = window.innerWidth - e.clientX;
      setRailWidth(Math.min(next, window.innerWidth * 0.45));
    },
    [setRailWidth]
  );
  const onDragEnd = useCallback((e: PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }, []);
  const onHandleKey = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      // Moving the handle left makes the rail wider.
      if (e.key === "ArrowLeft") setRailWidth(width + 16);
      else if (e.key === "ArrowRight") setRailWidth(width - 16);
      else if (e.key === "Home") setRailWidth(RAIL_MIN);
      else if (e.key === "End") setRailWidth(RAIL_MAX);
      else if (e.key === "Enter") resetRailWidth();
      else return;
      e.preventDefault();
    },
    [width, setRailWidth, resetRailWidth]
  );

  const [now, setNow] = useState<Date | null>(null);
  const [weather, setWeather] = useState<Loaded<WeatherNow>>(undefined);
  const [tasks, setTasks] = useState<Loaded<TaskRecord[]>>(undefined);
  const [quotes, setQuotes] = useState<Loaded<CryptoQuote[]>>(undefined);
  const [system, setSystem] = useState<Loaded<SystemSnapshot>>(undefined);

  useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      const prefs = await getPreferences();
      const location = prefs?.success ? prefs.data?.preferences.weatherLocation : null;
      const res = await getWeather(location ?? undefined);
      if (live) setWeather(res?.success ? (res.data?.value ?? null) : null);
    })();
    void (async () => {
      const res = await listTasks(false);
      if (live) setTasks(res?.success && res.data ? res.data.tasks : null);
    })();
    void (async () => {
      const res = await getCrypto(3);
      if (live) setQuotes(res?.success ? (res.data?.value ?? null) : null);
    })();
    void (async () => {
      const res = await getSystemSnapshot();
      if (live) setSystem(res?.success ? (res.data?.value ?? null) : null);
    })();
    return () => {
      live = false;
    };
  }, []);

  const due = (tasks ?? [])
    .filter((t) => !t.completedAt && ["OVERDUE", "TODAY"].includes(bucketFor(t)))
    .slice(0, 4);

  return (
    <aside
      data-testid="today-rail"
      aria-label="Today"
      style={{ width }}
      className="relative hidden shrink-0 flex-col overflow-hidden border-l border-sys-line bg-sys-deep min-[1180px]:flex"
    >
      {/* Drag to resize. A wide, invisible hit area on the rail's left edge. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side panel"
        aria-valuemin={RAIL_MIN}
        aria-valuemax={RAIL_MAX}
        aria-valuenow={width}
        tabIndex={0}
        data-testid="rail-resize"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
        onDoubleClick={resetRailWidth}
        onKeyDown={onHandleKey}
        title="Drag to resize. Double-click to reset."
        className="group/handle absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-col-resize touch-none justify-center outline-none"
      >
        <span
          aria-hidden="true"
          className={`h-full w-px transition-colors group-hover/handle:bg-sys-cyan/60 group-focus-visible/handle:bg-sys-cyan ${
            dragging ? "bg-sys-cyan" : "bg-transparent"
          }`}
        />
      </div>

      <div
        className={`thin-scroll min-h-0 px-5 py-5 ${compact ? "shrink-0 overflow-y-auto" : "flex-1 overflow-y-auto"}`}
        style={compact ? { maxHeight: "55%" } : undefined}
      >
      {compact && !readingsOpen ? (
        <button
          type="button"
          onClick={() => setReadingsOpen(true)}
          aria-expanded={false}
          aria-label="Show today, markets and system"
          data-testid="rail-summary"
          className="sys-focus group/strip -mx-1 flex w-[calc(100%+0.5rem)] items-center gap-2 rounded-lg px-1 py-1 text-left text-sm text-sys-text transition-colors hover:bg-white/[0.04]"
        >
          <span className="font-display tabular-nums">
            {now ? now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—"}
          </span>
          <span className="min-w-0 flex-1 truncate text-xs tabular-nums text-sys-dim">
            {[
              weather ? `${Math.round(weather.temperatureC)}°C` : null,
              due.length > 0 ? `${due.length} due` : null,
              quotes && quotes[0]
                ? `${quotes[0].symbol.toUpperCase()}${quotes[0].changePct24h != null ? ` ${quotes[0].changePct24h >= 0 ? "+" : ""}${quotes[0].changePct24h.toFixed(1)}%` : ""}`
                : null,
              system && system.cpu.loadPct.value != null ? `CPU ${Math.round(system.cpu.loadPct.value)}%` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <ChevronDown size={14} className="shrink-0 text-sys-dim transition-transform group-hover/strip:text-white" aria-hidden="true" />
        </button>
      ) : (
      <>
      {compact && (
        <button
          type="button"
          onClick={() => setReadingsOpen(false)}
          aria-expanded
          aria-label="Collapse today, markets and system"
          className="sys-focus -mt-1 mb-2 flex items-center gap-1 text-xs text-sys-dim transition-colors hover:text-white"
        >
          <ChevronDown size={13} className="rotate-180" aria-hidden="true" />
          Collapse
        </button>
      )}
      <p className="font-display text-4xl font-light tabular-nums text-sys-text">
        {now ? now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—"}
      </p>
      <p className={`mt-1 ${quiet}`}>
        {now?.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}
      </p>
      <p className={`mb-4 mt-1 ${quiet}`}>
        {weather === undefined
          ? "Reading the weather…"
          : weather === null
            ? "Weather is not available."
            : `${Math.round(weather.temperatureC)}°C${weather.location.label ? ` · ${weather.location.label}` : ""}`}
      </p>

      <Section title="Today">
        {tasks === undefined ? (
          <p className={quiet}>Loading…</p>
        ) : tasks === null ? (
          <p className={quiet}>Tasks could not be loaded.</p>
        ) : due.length === 0 ? (
          <p className={quiet}>Nothing due today.</p>
        ) : (
          <ul className="space-y-1.5">
            {due.map((t) => (
              <li key={t.id} className="flex items-baseline gap-2 text-sm text-sys-text">
                <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-sys-cyan" />
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                {bucketFor(t) === "OVERDUE" && <span className="text-xs text-sys-danger">Overdue</span>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Markets">
        {!quotes || quotes.length === 0 ? (
          <p className={quiet}>{quotes === undefined ? "Loading…" : "Prices are not available."}</p>
        ) : (
          <dl className="space-y-1.5">
            {quotes.map((q) => (
              <div key={q.id} className="flex items-baseline justify-between gap-2 text-sm">
                <dt className="text-sys-text">{q.symbol.toUpperCase()}</dt>
                <dd className="tabular-nums text-sys-dim">
                  ${q.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                  {q.changePct24h != null && (
                    <span className={`ml-2 ${q.changePct24h >= 0 ? "text-sys-ok" : "text-sys-danger"}`}>
                      {q.changePct24h >= 0 ? "+" : ""}
                      {q.changePct24h.toFixed(1)}%
                    </span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </Section>

      <Section title="System">
        {!system ? (
          <p className={quiet}>{system === undefined ? "Loading…" : "System readings are not available."}</p>
        ) : (
          <p className={`tabular-nums ${quiet}`}>
            {system.cpu.loadPct.value != null && `CPU ${Math.round(system.cpu.loadPct.value)}% · `}
            Memory {Math.round(system.memory.usedPct)}%
            {system.disk.value && ` · Disk ${Math.round(system.disk.value.usedPct)}%`}
          </p>
        )}
      </Section>

      {hasConversation && !compact && (
        <button
          type="button"
          onClick={onShowConversation}
          data-testid="rail-show-conversation"
          className="sys-focus mt-1 flex w-full items-center gap-2 rounded-lg border border-sys-line px-3 py-2 text-sm text-sys-text transition-colors hover:border-sys-cyan/50"
        >
          <MessageSquare size={14} aria-hidden="true" />
          Show conversation
        </button>
      )}
      </>
      )}
      </div>

      {/* Whatever belongs under the readings: the live conversation, which
          takes all the height that is left. */}
      {compact && <div className="flex min-h-0 flex-1 flex-col">{children}</div>}
    </aside>
  );
}
