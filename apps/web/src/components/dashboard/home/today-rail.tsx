"use client";

// ---------------------------------------------------------------------------
// The right rail: time, weather, today's work, markets and this machine.
//
// Same endpoints as the widgets. A figure that could not be read is left out
// with a short reason; nothing here is estimated or filled in.
// ---------------------------------------------------------------------------

import { useEffect, useState, type ReactNode } from "react";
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

export function TodayRail({ children }: { children?: ReactNode }) {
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
      className="no-scrollbar hidden w-[300px] shrink-0 flex-col overflow-y-auto border-l border-sys-line bg-sys-deep px-5 py-5 min-[1180px]:flex 2xl:w-[340px]"
    >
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

      {/* Whatever belongs under the readings, e.g. the live conversation. */}
      {children}
    </aside>
  );
}
