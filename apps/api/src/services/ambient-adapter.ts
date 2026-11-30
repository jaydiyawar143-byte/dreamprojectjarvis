import type {
  AmbientOutcome,
  MarketPort,
  MarketQuote,
  SystemPort,
  SystemReading,
  TodoChanges,
  TodoPort,
  TasksPort,
  TaskReading,
  WeatherPort,
  WeatherReading,
} from "@jarvis/tools";
import { JARVIS_TASK_CREATOR } from "@jarvis/core";
import { getWeather } from "./providers/weather-provider.js";
import { getTopCrypto } from "./providers/market-provider.js";
import { ensureFresh as ensureSystemFresh, snapshot as systemSnapshot, type SystemSnapshot } from "./providers/system-monitor.js";

// ---------------------------------------------------------------------------
// Ambient adapter — the ports in `@jarvis/tools`, over the providers the
// dashboard already uses.
//
// The same shape as `maps-adapter.ts`, and for the same reason: the tools
// package must not know about HTTP, API keys or which vendor answered, and the
// providers must not know they are being called by an agent rather than a
// widget. Everything here is translation.
//
// NOTHING IS FETCHED TWICE. These call the very same cached provider functions
// the `/api/v1/weather`, `/markets/crypto` and `/system` routes call, so an
// agent asking for a price and a widget showing one hit the same cache entry
// and report the same number. Two code paths to the same vendor is how a
// dashboard ends up disagreeing with the assistant on screen.
// ---------------------------------------------------------------------------

/** Open-Meteo's WMO code, in the provider's own vocabulary. */
const WMO: Record<number, string> = {
  0: "Clear sky",
  1: "Mainly clear",
  2: "Partly cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Depositing rime fog",
  51: "Light drizzle",
  53: "Moderate drizzle",
  55: "Dense drizzle",
  61: "Slight rain",
  63: "Moderate rain",
  65: "Heavy rain",
  71: "Slight snow",
  73: "Moderate snow",
  75: "Heavy snow",
  80: "Rain showers",
  81: "Moderate rain showers",
  82: "Violent rain showers",
  95: "Thunderstorm",
  96: "Thunderstorm with hail",
  99: "Thunderstorm with heavy hail",
};

// A code with no mapping returns null rather than "Unknown": an absent
// condition renders as absent, where a literal "Unknown" reads like a reading.
const describeCode = (code: number): string | null => WMO[code] ?? null;

export function createWeatherPort(): WeatherPort {
  return {
    async current(latitude, longitude, label): Promise<AmbientOutcome<WeatherReading>> {
      const result = await getWeather(latitude, longitude, label);
      if (!result.data) {
        return {
          data: null,
          source: result.meta.source,
          ...(result.meta.reason ? { reason: result.meta.reason } : {}),
        };
      }

      const w = result.data;
      const reading: WeatherReading = {
        temperatureC: w.temperatureC,
        feelsLikeC: w.feelsLikeC,
        humidityPct: w.humidityPct,
        windKph: w.windKph,
        condition: describeCode(w.code),
        location: {
          label: w.location.label ?? label ?? "Current location",
          latitude: w.location.latitude,
          longitude: w.location.longitude,
        },
        forecast: w.forecast.slice(0, 5).map((d) => ({
          date: d.date,
          minC: d.minC,
          maxC: d.maxC,
          condition: describeCode(d.code),
        })),
      };

      return { data: reading, source: result.meta.source, observedAt: result.meta.observedAt };
    },
  };
}

/**
 * How a person names a coin, mapped to the id the provider wants.
 *
 * Deliberately small and explicit. The alternative — passing the user's word
 * straight through — makes "sol" resolve to whatever CoinGecko happens to list
 * under that ticker, and a price for the wrong asset is worse than no price.
 * An unrecognised name is reported as unavailable, not guessed at.
 */
const COIN_IDS: Record<string, string> = {
  btc: "bitcoin",
  bitcoin: "bitcoin",
  eth: "ethereum",
  ether: "ethereum",
  ethereum: "ethereum",
  sol: "solana",
  solana: "solana",
};

export function createMarketPort(): MarketPort {
  return {
    async quotes(symbols): Promise<AmbientOutcome<MarketQuote[]>> {
      const wanted = symbols
        .map((s) => COIN_IDS[s.toLowerCase().trim()])
        .filter((id): id is string => Boolean(id));

      const unknown = symbols.filter((s) => !COIN_IDS[s.toLowerCase().trim()]);

      if (wanted.length === 0) {
        return {
          data: null,
          source: "CoinGecko",
          reason: `No supported market data for ${unknown.join(", ")}. Supported: Bitcoin, Ethereum, Solana.`,
        };
      }

      const ids = [...new Set(wanted)];
      const result = await getTopCrypto(ids.length, ids);
      if (!result.data) {
        return {
          data: null,
          source: result.meta.source,
          ...(result.meta.reason ? { reason: result.meta.reason } : {}),
        };
      }

      const quotes: MarketQuote[] = result.data.map((q) => ({
        symbol: q.symbol.toUpperCase(),
        name: q.name,
        price: q.price,
        currency: "USD",
        changePct24h: q.changePct24h,
        // The list endpoint does not return these. `null` says so; a zero
        // would be read as a measurement.
        marketCap: null,
        volume24h: null,
      }));

      return { data: quotes, source: result.meta.source, observedAt: result.meta.observedAt };
    },
  };
}

/**
 * The caller's own tasks, over the repository the `/tasks` route already uses.
 *
 * `userId` is threaded straight through to `list`, which scopes its query by
 * owner in SQL. There is no path here that reads a task belonging to anyone
 * else, and none that writes: creating and completing tasks stay on the
 * existing route, behind the permissions they already had.
 */
/**
 * The caller's own to-dos, written and read back through the SAME repository
 * the `/command-center/tasks` route and `tasks.list` use, so a to-do made in
 * chat is the row the Tasks widget shows.
 *
 * `createdBy` is left null: a to-do the user asked for is theirs, not JARVIS's
 * own work (`JARVIS_TASK_CREATOR`), and `tasks.list` — which excludes that
 * creator — must be able to see it. Every call takes the authenticated
 * `userId`, and `get` reads through `findOwned`, so another account's row is
 * never returned.
 */
export function createTodosPort(tasks: {
  create(
    userId: string,
    input: { title: string; description?: string | null; dueAt?: Date | null; priority?: "LOW" | "NORMAL" | "HIGH"; createdBy?: string | null }
  ): Promise<{ id: string }>;
  findOwned(
    userId: string,
    taskId: string
  ): Promise<{
    id: string;
    title: string;
    description: string | null;
    dueAt: Date | string | null;
    priority: string;
    status: string;
    completedAt: Date | string | null;
  } | null>;
  /**
   * The repository's owner-scoped update: the user id is in its WHERE clause, and
   * `excludeCreatedBy` keeps JARVIS's own work out of reach. Null means "no such
   * to-do, not yours, or not a to-do" — one answer for all three.
   */
  updateOwned?(
    userId: string,
    taskId: string,
    input: { title?: string; description?: string | null; dueAt?: Date | null; priority?: "LOW" | "NORMAL" | "HIGH"; completed?: boolean },
    options?: { excludeCreatedBy?: string }
  ): Promise<{ id: string } | null>;
}): TodoPort {
  const updateOwned = tasks.updateOwned?.bind(tasks);
  return {
    ...(updateOwned
      ? {
          async update(userId: string, id: string, changes: TodoChanges) {
            try {
              const row = await updateOwned(
                userId,
                id,
                {
                  ...(changes.title !== undefined ? { title: changes.title } : {}),
                  ...(changes.description !== undefined ? { description: changes.description } : {}),
                  ...(changes.priority !== undefined ? { priority: changes.priority } : {}),
                  ...(changes.dueAt !== undefined ? { dueAt: changes.dueAt === null ? null : new Date(changes.dueAt) } : {}),
                  ...(changes.done !== undefined ? { completed: changes.done } : {}),
                },
                // The to-do surface may not edit JARVIS's own work: Scheduler V1
                // re-plans from a work task's title at run time.
                { excludeCreatedBy: JARVIS_TASK_CREATOR }
              );
              return row
                ? ({ ok: true } as const)
                : ({ ok: false, code: "NOT_FOUND", reason: "No such to-do." } as const);
            } catch {
              // A database message is an internal detail.
              return { ok: false, code: "FAILED", reason: "The to-do could not be updated. Nothing was confirmed as changed." } as const;
            }
          },
        }
      : {}),
    async create(userId, input) {
      try {
        const row = await tasks.create(userId, {
          title: input.title,
          description: input.description,
          dueAt: input.dueAt ? new Date(input.dueAt) : null,
          priority: input.priority,
          createdBy: null,
        });
        return { ok: true, id: row.id };
      } catch {
        // A database message is an internal detail; this is all the person can act on.
        return { ok: false, reason: "The to-do could not be saved. Nothing was created." };
      }
    },
    async get(userId, id) {
      const row = await tasks.findOwned(userId, id);
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        priority: row.priority,
        status: row.status,
        dueAt: row.dueAt ? new Date(row.dueAt).toISOString() : null,
        done: row.completedAt !== null,
      };
    },
  };
}

export function createTasksPort(tasks: {
  list(
    userId: string,
    options: { includeCompleted?: boolean; limit?: number; excludeCreatedBy?: string }
  ): Promise<
    Array<{ id: string; title: string; dueAt: Date | string | null; priority: string; completedAt: Date | string | null }>
  >;
}): TasksPort {
  return {
    async list(userId, options): Promise<AmbientOutcome<TaskReading[]>> {
      try {
        const rows = await tasks.list(userId, {
          includeCompleted: options.includeCompleted,
          limit: 50,
          // Core V1.1 — todos only.
          //
          // `tasks.list` answers "what is due?", and work JARVIS is carrying
          // out is not a todo the user has to do. Without this, asking about
          // due items returned undated work tasks mixed in with real
          // reminders. The work surface is `task.list`.
          excludeCreatedBy: JARVIS_TASK_CREATOR,
        });
        return {
          data: rows.map((t) => ({
            id: t.id,
            title: t.title,
            dueAt: t.dueAt ? new Date(t.dueAt).toISOString() : null,
            priority: t.priority,
            done: t.completedAt !== null,
          })),
          source: "JARVIS tasks",
          observedAt: new Date().toISOString(),
        };
      } catch {
        // The reason is deliberately vague to the model: a database error
        // message is an internal detail, and "could not be read" is all the
        // user can act on.
        return { data: null, source: "JARVIS tasks", reason: "Your tasks could not be read." };
      }
    },
  };
}

/**
 * The reading the `system.status` tool returns, built from one snapshot.
 * Pure, so a test can hand it a snapshot and read exactly what a model would.
 */
export function readingFromSnapshot(s: SystemSnapshot): SystemReading {
  // `Maybe<T>` carries either a value or the provider's reason for not having
  // one, and WHICH kind of "not having one" it is. Both are preserved: "no
  // sensor is exposed", "not measured yet" and "measurement failed" are three
  // different answers and the only honest alternative to a number.
  const maybe = (label: string, m: { value: number | null; reason?: string; state?: "unavailable" | "not_sampled" | "failed" }, unit: string, detail?: string) => ({
    label,
    value: m.value,
    unit,
    reason: m.value === null ? (m.reason ?? "No sensor is exposed by this system") : null,
    ...(m.value === null && m.state ? { state: m.state } : {}),
    ...(detail ? { detail } : {}),
  });

  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  const where = s.containerized ? "the container or virtual machine the JARVIS API runs in" : "the computer or virtual machine the JARVIS API process runs on";

  const cpuDetail =
    s.cpu.loadPct.value !== null && s.cpu.loadWindowMs !== null
      ? `Average CPU load over the last ${(s.cpu.loadWindowMs / 1000).toFixed(1)} s, not an instant reading.`
      : undefined;

  const disk = s.disk.value;
  const diskMetric = {
    label: "Disk",
    value: disk?.usedPct ?? null,
    unit: "%",
    reason: disk ? null : (s.disk.reason ?? "Not reported"),
    ...(!disk && s.disk.state ? { state: s.disk.state } : {}),
    ...(disk
      ? {
          detail: `Measured filesystem: ${disk.mount}${disk.filesystem && disk.filesystem !== disk.mount ? ` (${disk.filesystem})` : ""}, the largest one found — ${gb(disk.usedBytes)} of ${gb(disk.totalBytes)} GB used. Other drives are not included.`,
        }
      : {}),
  };

  return {
    metrics: [
      maybe("CPU", s.cpu.loadPct, "%", cpuDetail),
      {
        label: "Memory",
        value: s.memory.usedPct,
        unit: "%",
        reason: null,
        detail: `Whole-system memory in use (${gb(s.memory.usedBytes)} of ${gb(s.memory.totalBytes)} GB) on ${where}; not the memory of the JARVIS process.`,
      },
      maybe("CPU temp", s.cpu.temperatureC, "°C"),
      maybe("GPU", s.gpu.utilizationPct, "%", "Utilisation of the first graphics controller only."),
      diskMetric,
    ],
    model: s.cpu.model,
    uptimeSeconds: s.uptimeSeconds,
    scope: `These readings describe ${where}.${s.containerized ? " They are not necessarily the user's own computer." : ""}`,
    howToRead:
      "State what 'scope' says the readings describe. A metric with a null value has NO reading: say its 'reason', and keep 'unavailable' (no sensor), 'not_sampled' (not measured yet) and 'failed' (measurement did not complete) apart. Never say 0 for a null. CPU is an average over the window in its 'detail'. Disk is ONE filesystem, named in its 'detail'. Memory is whole-system memory, not the JARVIS process.",
  };
}

export function createSystemPort(): SystemPort {
  return {
    async snapshot(): Promise<AmbientOutcome<SystemReading>> {
      // A chat question has no dashboard behind it to keep the slow tier and the
      // CPU baseline fresh, so ask for a fresh measurement here (bounded, shared
      // with any refresh already running, and never throwing).
      await ensureSystemFresh();
      const s = systemSnapshot();
      return { data: readingFromSnapshot(s), source: s.containerized ? "container" : "host", observedAt: s.at };
    },
  };
}
