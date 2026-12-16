import { BaseTool } from "../base-tool.js";
import type { ToolContext, ToolResult } from "@jarvis/core";
import type { CurrentLocationPort, MapsPort } from "./maps-tools.js";

// ---------------------------------------------------------------------------
// Ambient tools — weather, markets, and this machine.
//
// ---------------------------------------------------------------------------
// WHY THESE EXIST.
//
// The dashboard could already show a weather card, a price row and a CPU gauge,
// because the widgets call the API directly. The ASSISTANT could not. Ask it
// "aaj Solana ka kya price hai?" and there was no tool to answer with, which
// leaves a language model holding a question about a number it cannot look up —
// the exact situation that produces a confident, invented price.
//
// So these are not new capabilities. They are the capabilities the dashboard
// already had, made reachable by the agent, over the SAME providers: the
// CoinGecko client, the Open-Meteo client and the host telemetry collector are
// untouched and unduplicated. Only the port in front of them is new.
//
// All three are READ_ONLY and require no approval. They cannot write, cannot
// spend, and cannot reach anything the user's dashboard could not already see.
// ---------------------------------------------------------------------------

/** What every ambient port call returns. Mirrors `MapsOutcome`. */
export interface AmbientOutcome<T> {
  data: T | null;
  /** The provider that actually answered. Never a brand we did not call. */
  source: string;
  /** Present when `data` is null, in the provider's own words. */
  reason?: string;
  /** When the DATA was observed, not when it was fetched. */
  observedAt?: string;
}

export interface WeatherReading {
  temperatureC: number;
  feelsLikeC: number | null;
  humidityPct: number | null;
  windKph: number | null;
  /** The provider's condition text. Not our paraphrase. */
  condition: string | null;
  location: { label: string; latitude: number; longitude: number };
  forecast: Array<{ date: string; minC: number; maxC: number; condition: string | null }>;
}

export interface MarketQuote {
  symbol: string;
  name: string;
  price: number;
  currency: string;
  changePct24h: number | null;
  marketCap: number | null;
  volume24h: number | null;
}

export interface SystemReading {
  /**
   * `null` value means there is no reading. It never means zero. `state` says
   * WHY, in three distinct ways that must not be merged: `unavailable` (the
   * system exposes no such sensor), `not_sampled` (nothing has measured it
   * yet) and `failed` (a measurement was attempted and did not complete).
   * `detail` says what a present value actually measures.
   */
  metrics: Array<{
    label: string;
    value: number | null;
    unit: string;
    reason: string | null;
    state?: "unavailable" | "not_sampled" | "failed";
    detail?: string;
  }>;
  model: string;
  uptimeSeconds: number;
  /** What machine or environment these readings describe, in a sentence. */
  scope?: string;
  /** How a reader must treat a missing value, a CPU figure, the disk and memory. */
  howToRead?: string;
}

export interface WeatherPort {
  current(latitude: number, longitude: number, label?: string): Promise<AmbientOutcome<WeatherReading>>;
}

export interface MarketPort {
  /** `symbols` are user-facing names or tickers; the adapter maps them. */
  quotes(symbols: string[]): Promise<AmbientOutcome<MarketQuote[]>>;
}

export interface SystemPort {
  /** May be asynchronous: taking a fresh measurement can take a moment. */
  snapshot(): AmbientOutcome<SystemReading> | Promise<AmbientOutcome<SystemReading>>;
}

export interface TaskReading {
  id: string;
  title: string;
  /** ISO timestamp, or null when the task has no due date. */
  dueAt: string | null;
  priority: string;
  done: boolean;
}

export interface TasksPort {
  /**
   * The CALLER's tasks. `userId` is the authenticated user, never a parameter
   * the model supplied — see the note on `TasksListTool.execute`.
   */
  list(userId: string, options: { includeCompleted: boolean }): Promise<AmbientOutcome<TaskReading[]>>;
}

abstract class AmbientTool extends BaseTool {
  constructor(
    id: string,
    name: string,
    description: string,
    parameters: { name: string; type: string; description: string; required: boolean }[]
  ) {
    super(id, name, description, "research", parameters, false, ["read"], "READ_ONLY", "1.0.0", true);
  }

  protected fromOutcome(outcome: { reason?: string }, fallback: string): ToolResult {
    return this.failure(outcome.reason ?? fallback);
  }
}

// ---------------------------------------------------------------------------
// weather.current
// ---------------------------------------------------------------------------

export class WeatherCurrentTool extends AmbientTool {
  constructor(
    private readonly weather: WeatherPort,
    private readonly maps: MapsPort,
    private readonly location: CurrentLocationPort
  ) {
    super(
      "weather.current",
      "Current Weather",
      "Get the real current weather and short forecast for a place, or for the user's current location when no place is given.",
      [{ name: "place", type: "string", description: "Place name. Omit for the user's current location.", required: false }]
    );
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const place = typeof params.place === "string" ? params.place.trim() : "";

    let latitude: number;
    let longitude: number;
    let label: string;

    if (place && !/^(here|my location|current location|meri location)$/i.test(place)) {
      const found = await this.maps.geocode(place, 1, context.userId);
      const first = found.data?.[0];
      if (!first) return this.fromOutcome(found, `No place matched "${place}".`);
      latitude = first.latitude;
      longitude = first.longitude;
      label = first.name;
    } else {
      // Never guessed. No fix means we ask, which is what §13 requires — a
      // weather report for a city the user is not in is worse than no report.
      const coords = await this.location.get(context.userId);
      if (!coords) {
        return this.failure(
          "No current location is available. Ask the user which place they mean, or ask them to allow location access."
        );
      }
      latitude = coords.latitude;
      longitude = coords.longitude;
      const here = await this.maps.reverseGeocode(latitude, longitude, context.userId);
      label = here.data?.name ?? "Current location";
    }

    const result = await this.weather.current(latitude, longitude, label);
    if (!result.data) return this.fromOutcome(result, "Weather data could not be retrieved.");

    return this.success(
      { weather: result.data },
      { source: result.source, observedAt: result.observedAt, readOnly: true }
    );
  }
}

// ---------------------------------------------------------------------------
// market.quote
// ---------------------------------------------------------------------------

export class MarketQuoteTool extends AmbientTool {
  constructor(private readonly market: MarketPort) {
    super(
      "market.quote",
      "Market Quote",
      // The wording is load-bearing, and each sentence fixes an observed
      // failure rather than describing the tool for its own sake.
      //
      //  * "or whether it is worth buying" — without it the model answered
      //    "Solana mein invest karna chahiye?" from memory, with no quote
      //    fetched, which is an investment opinion about a price it never saw.
      //  * "list EVERY asset" — without it "Bitcoin ka bhi" fetched only
      //    Bitcoin, and the comparison the user asked for replaced the thing
      //    they were comparing it to.
      "Get the real current price and 24h change for one or more cryptocurrencies. " +
        "Use this before answering ANY question about what something costs, how it has moved, " +
        "or whether it is worth buying — never answer those from memory. " +
        "When the user adds an asset to something already under discussion " +
        "(\"bitcoin ka bhi\", \"compare both\"), list EVERY asset in the conversation " +
        "in a single call, not just the newest one. " +
        // Third observed failure: asked "should I invest in Solana?", the model
        // declined to advise — correctly — and in declining also never looked
        // up the price, so the user got neither advice nor the figures. Reading
        // a public price is not advice, and the two decisions are separate.
        "Reading a price is NOT financial advice: fetch the quote even when you " +
        "intend to decline the recommendation, so the user can at least see the " +
        "current figures alongside your reasoning.",
      [
        {
          name: "symbols",
          type: "string",
          description: "Comma-separated names or tickers, e.g. 'solana' or 'bitcoin,ethereum'",
          required: true,
        },
      ]
    );
  }

  async execute(params: Record<string, unknown>, _context: ToolContext): Promise<ToolResult> {
    const raw = typeof params.symbols === "string" ? params.symbols : "";
    const symbols = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40)
      // Six is the widest comparison the market surface renders, and a longer
      // list is a sign the model is fishing rather than answering.
      .slice(0, 6);

    if (symbols.length === 0) return this.failure("Name at least one asset, e.g. 'solana'.");

    const result = await this.market.quotes(symbols);
    if (!result.data || result.data.length === 0) {
      return this.fromOutcome(result, `No market data was available for ${symbols.join(", ")}.`);
    }

    return this.success(
      { quotes: result.data },
      { source: result.source, observedAt: result.observedAt, readOnly: true }
    );
  }
}

// ---------------------------------------------------------------------------
// time.now
// ---------------------------------------------------------------------------

/**
 * The current time, so the assistant can SAY it.
 *
 * This looks redundant next to the clock surface, and is not. Without it the
 * model has no clock at all, so "abhi kya time hua hai?" was answered with
 * "main samay ki jaankari nahi de sakta" — while a clock surface opened
 * alongside showing the time. An assistant contradicting its own interface is
 * worse than one that simply lacks a feature.
 *
 * No port: the time is `Date`, and a zone conversion is `Intl`. Reaching over a
 * network for something the process already knows would add a failure mode to
 * the most reliable answer JARVIS can give.
 */
export class TimeNowTool extends AmbientTool {
  constructor() {
    super(
      "time.now",
      "Current Time",
      "Get the real current time, optionally in a named city or IANA timezone. Use this whenever the user asks what time it is — never answer a time question from memory.",
      [
        {
          name: "timeZone",
          type: "string",
          description: "IANA zone such as 'Asia/Kolkata' or 'Europe/London'. Omit for the server's local zone.",
          required: false,
        },
      ]
    );
  }

  async execute(params: Record<string, unknown>, _context: ToolContext): Promise<ToolResult> {
    const requested = typeof params.timeZone === "string" ? params.timeZone.trim() : "";
    const now = new Date();

    try {
      const timeZone = requested || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const time = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(now);
      const date = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(now);

      return this.success(
        { time, date, timeZone, iso: now.toISOString() },
        { source: "system clock", readOnly: true }
      );
    } catch {
      // An unknown zone is reported, not silently answered as UTC — the wrong
      // city's time under the right city's name is the worst possible outcome.
      return this.failure(`"${requested}" is not a timezone I can resolve.`);
    }
  }
}

// ---------------------------------------------------------------------------
// system.status
// ---------------------------------------------------------------------------

export class SystemStatusTool extends AmbientTool {
  constructor(private readonly system: SystemPort) {
    super(
      "system.status",
      "System Status",
      "Read this machine's real telemetry: CPU, memory, disk, network, and temperatures where the hardware exposes them.",
      []
    );
  }

  async execute(_params: Record<string, unknown>, _context: ToolContext): Promise<ToolResult> {
    const result = await this.system.snapshot();
    if (!result.data) return this.fromOutcome(result, "System telemetry is not available.");

    // The result's shape is `{ system }`, as it has always been. The guidance on
    // how to read it travels INSIDE the reading (`howToRead`, set by the port),
    // because only `data` reaches the model — result metadata is not rendered.
    return this.success(
      { system: result.data },
      { source: result.source, observedAt: result.observedAt, readOnly: true }
    );
  }
}

// ---------------------------------------------------------------------------
// tasks.list
// ---------------------------------------------------------------------------

export class TasksListTool extends AmbientTool {
  constructor(private readonly tasks: TasksPort) {
    super(
      "tasks.list",
      "List Todos and Reminders",
      "Your dated todos and reminders — use for questions like what is due, what's pending today, " +
        "or what todos do I have. Returns title, due date, priority and whether each is done. " +
        "This is the user's OWN to-do list. It is NOT the work JARVIS was asked to carry out: " +
        "for 'what are you working on', 'what did you finish', tasks JARVIS just created, " +
          "or any pending JARVIS work, use task.list instead. This tool never returns " +
          "JARVIS-created work. Never answer from memory or from earlier in the conversation.",
      [
        {
          name: "includeCompleted",
          type: "boolean",
          description: "Include tasks already finished. Default false — pending only.",
          required: false,
        },
      ]
    );
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    // ---------------------------------------------------------------------
    // TENANT ISOLATION.
    //
    // The owner is `context.userId` — the AUTHENTICATED caller — and there is
    // deliberately no `userId` parameter for the model to fill in. A tool that
    // accepted one would be a tool that could be talked into reading somebody
    // else's task list, and no amount of prompt wording makes that safe.
    // ---------------------------------------------------------------------
    const includeCompleted = params.includeCompleted === true;

    const result = await this.tasks.list(context.userId, { includeCompleted });
    if (!result.data) return this.fromOutcome(result, "Tasks could not be loaded.");

    // An empty list is a SUCCESS carrying zero rows, not a failure. "Nothing is
    // due" is a real answer, and reporting it as an error would make the
    // assistant apologise for a clear diary.
    return this.success(
      { tasks: result.data, count: result.data.length, includeCompleted },
      { source: result.source, observedAt: result.observedAt, readOnly: true }
    );
  }
}

// ---------------------------------------------------------------------------
// tasks.create
// ---------------------------------------------------------------------------

/** The priorities a to-do can have. The same three the dashboard and `/command-center/tasks` accept. */
export const TODO_PRIORITIES = ["LOW", "NORMAL", "HIGH"] as const;
export type TodoPriority = (typeof TODO_PRIORITIES)[number];

/** A to-do as it was READ BACK from the store, never as it was asked for. */
export interface TodoView {
  id: string;
  title: string;
  description: string | null;
  priority: string;
  status: string;
  /** ISO timestamp, or null when there is no due date. */
  dueAt: string | null;
  done: boolean;
}

/**
 * What the to-do tool may do: one write and one read of the same table the
 * Tasks widget and `tasks.list` read. Both are scoped to the caller by the
 * implementation, and neither takes any other user's id.
 */
export interface TodoPort {
  create(
    userId: string,
    input: { title: string; description: string | null; priority: TodoPriority; dueAt: string | null }
  ): Promise<{ ok: true; id: string } | { ok: false; reason: string }>;
  /** The stored row, or null when it is not there (or not the caller's). */
  get(userId: string, id: string): Promise<TodoView | null>;
  /**
   * Change ONLY the fields given, on a to-do the caller owns. A to-do that is
   * not found, not the caller's, or not a to-do at all (JARVIS's own work) all
   * answer NOT_FOUND — one answer, so this cannot be used to probe whose task
   * an id is. Optional: a deployment without it registers no `tasks.update`.
   */
  update?(userId: string, id: string, changes: TodoChanges): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND" | "FAILED"; reason: string }>;
}

/** The fields `tasks.update` may change. A field that is absent is not touched. */
export interface TodoChanges {
  title?: string;
  /** `null` clears it. */
  description?: string | null;
  priority?: TodoPriority;
  /** ISO instant; `null` clears the due date. */
  dueAt?: string | null;
  /** true completes, false reopens. */
  done?: boolean;
}

const TODO_TITLE_MAX = 200;
const TODO_DESCRIPTION_MAX = 4000;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Create ONE to-do on the user's own list.
 *
 * This is the tool for "create a task", "add a to-do", "remind me to…" in the
 * user's own words. It is NOT `task.create`, which records work JARVIS itself
 * is to carry out, and it is NOT any marketing tool: a to-do is not a content
 * item, its priority is not a content status, and its title is not a content id.
 *
 * The result is what was READ BACK from the store after the write: the stored
 * id, priority and status. If the read-back does not find the row, the result
 * says `verified: false` and says not to call it confirmed.
 *
 * NO DUPLICATE PREVENTION. The task store has no uniqueness rule and no
 * idempotency key for to-dos, and none is invented here: asking for the same
 * title twice stores two to-dos. Said in the description so a model does not
 * promise otherwise.
 */
export class TasksCreateTool extends BaseTool {
  constructor(private readonly todos: TodoPort) {
    super(
      "tasks.create",
      "Create To-do",
      "Create ONE to-do on the user's own task list, with an optional priority and due date. " +
        "USE THIS for 'create a task', 'add a to-do', 'make three high-priority tasks' — call it once per task, with each task's own title. " +
        "Priority is LOW, NORMAL or HIGH and goes in `priority`; it is never a status and never part of the title. " +
        "NOT for work JARVIS itself should carry out (task.create), and NOT for the content calendar (marketing tools): a to-do's title is never a content id. " +
        "The result shows the task as read back from the store, with its real id, priority and status; if `verified` is not true, do not say it was saved. " +
        "Creating the same title twice creates two to-dos — there is no duplicate check, so look at the user's list (tasks.list) before adding what may already be there.",
      "system",
      [
        { name: "title", type: "string", description: "What the user has to do, in their own words. Max 200 characters.", required: true },
        { name: "description", type: "string", description: "Any detail the user gave. Optional.", required: false },
        { name: "priority", type: "string", description: "LOW, NORMAL (default) or HIGH.", required: false },
        { name: "dueAt", type: "string", description: "ISO 8601 date-time WITH an offset, e.g. 2026-12-01T09:00:00+05:30. Only if the user gave a date and time. Optional.", required: false },
      ],
      false,
      ["read", "write"],
      "LOW_IMPACT"
    );
  }

  override validate(params: Record<string, unknown>): boolean {
    return typeof params.title === "string" && params.title.trim().length > 0;
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    // The owner is `context.userId`, the authenticated caller. There is no
    // `userId` parameter, so nothing a model sends can name another account.
    const title = typeof params.title === "string" ? params.title.trim() : "";
    if (!title) return this.failure("A to-do needs a title.");
    if (title.length > TODO_TITLE_MAX) return this.failure(`A to-do's title can be at most ${TODO_TITLE_MAX} characters.`);

    // An unrecognised priority is refused, not quietly turned into NORMAL: a
    // "HIGH" that silently became "NORMAL" would be a wrong answer about what
    // was stored.
    let priority: TodoPriority = "NORMAL";
    if (params.priority !== undefined && params.priority !== null && params.priority !== "") {
      const wanted = typeof params.priority === "string" ? params.priority.trim().toUpperCase() : "";
      if (!(TODO_PRIORITIES as readonly string[]).includes(wanted)) {
        return this.failure(`"${String(params.priority).slice(0, 40)}" is not a priority. Use LOW, NORMAL or HIGH.`);
      }
      priority = wanted as TodoPriority;
    }

    let dueAt: string | null = null;
    if (params.dueAt !== undefined && params.dueAt !== null && params.dueAt !== "") {
      if (typeof params.dueAt !== "string" || !ISO_WITH_OFFSET.test(params.dueAt.trim()) || Number.isNaN(Date.parse(params.dueAt.trim()))) {
        return this.failure("dueAt must be an ISO 8601 date-time with an offset, such as 2026-12-01T09:00:00+05:30.");
      }
      dueAt = new Date(params.dueAt.trim()).toISOString();
    }

    const description =
      typeof params.description === "string" && params.description.trim()
        ? params.description.trim().slice(0, TODO_DESCRIPTION_MAX)
        : null;

    let created: Awaited<ReturnType<TodoPort["create"]>>;
    try {
      created = await this.todos.create(context.userId, { title, description, priority, dueAt });
    } catch {
      return this.failure("The to-do could not be saved. Nothing was created.");
    }
    if (!created.ok) return this.failure(created.reason);

    // The read-back is a separate read of the stored row. What is reported is
    // what it returned, never what was asked for.
    let stored: TodoView | null = null;
    try {
      stored = await this.todos.get(context.userId, created.id);
    } catch {
      stored = null;
    }

    if (!stored || stored.id !== created.id) {
      return this.success(
        {
          verified: false,
          taskId: created.id,
          note: "The to-do was written, but reading it back did not confirm it. Do not tell the user it is saved and confirmed; say it could not be verified and check their list with tasks.list.",
        },
        { taskId: created.id, readOnly: false }
      );
    }

    const matches = stored.priority === priority && stored.title === title;
    return this.success(
      {
        verified: matches,
        task: stored,
        note: matches
          ? "Saved on the user's to-do list and confirmed by reading it back. Report the stored id, priority and status as shown."
          : "Saved, but the stored title or priority differs from what was asked. Report what is stored, not what was requested.",
      },
      { taskId: stored.id, readOnly: false }
    );
  }
}

// ---------------------------------------------------------------------------
// tasks.update
// ---------------------------------------------------------------------------

/** Why an update did not happen, as a stable code a caller can branch on. */
export type TodoUpdateCode = "UNAUTHENTICATED" | "INVALID_INPUT" | "NOT_FOUND" | "UPDATE_FAILED" | "NOT_VERIFIED";

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Update, complete or reopen ONE to-do on the user's own list.
 *
 * Acts for `context.userId` and nobody else: there is no user parameter, the
 * to-do is looked up in that user's scope before anything is written, and the
 * write itself is scoped to that user in the store's WHERE clause, so a task
 * that is not theirs is never touched — and cannot be told apart from one that
 * does not exist.
 *
 * Only the fields that were GIVEN change. After the write the row is read back
 * in the same scope and compared: each requested change must be there, and each
 * field that was not requested must be what it was before. If either fails, or
 * the read-back cannot be done, this is a FAILURE (`NOT_VERIFIED`), never a
 * success — the person is told the change was not confirmed.
 */
export class TasksUpdateTool extends BaseTool {
  constructor(private readonly todos: TodoPort & Required<Pick<TodoPort, "update">>) {
    super(
      "tasks.update",
      "Update To-do",
      "Update, COMPLETE or REOPEN one to-do on the user's own task list, by its id. " +
        "USE THIS for 'mark task X as done', 'complete task X', 'reopen it', 'make it high priority', 'rename it', 'move the due date'. " +
        "Get the id from tasks.list (or from the result of tasks.create) — never invent one and never use the title as the id. " +
        "Send only what changes: done=true completes it, done=false reopens it. Priority is LOW, NORMAL or HIGH. An empty description or dueAt clears it. " +
        "NOT for work JARVIS itself carries out (task.updateStatus) and NOT for the marketing content calendar (marketing tools). " +
        "The result is the to-do as READ BACK from the store with `verified: true`. If the call fails, or `verified` is not true, the change is NOT confirmed — do not tell the user it was done.",
      "system",
      [
        { name: "taskId", type: "string", description: "The to-do's id, exactly as tasks.list returned it.", required: true },
        { name: "done", type: "boolean", description: "true to complete the to-do, false to reopen it.", required: false },
        { name: "title", type: "string", description: "New title (max 200 characters).", required: false },
        { name: "description", type: "string", description: "New description, or an empty string to clear it.", required: false },
        { name: "priority", type: "string", description: "LOW, NORMAL or HIGH.", required: false },
        { name: "dueAt", type: "string", description: "ISO 8601 date-time WITH an offset, e.g. 2026-12-01T09:00:00+05:30, or an empty string to clear the due date.", required: false },
      ],
      false,
      ["read", "write"],
      "LOW_IMPACT"
    );
  }

  override validate(params: Record<string, unknown>): boolean {
    return typeof params.taskId === "string" && params.taskId.trim().length > 0;
  }

  private refuse(code: TodoUpdateCode, message: string): ToolResult {
    return { success: false, error: message, metadata: { toolId: this.id, code } };
  }

  async execute(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    // The owner is the authenticated caller. Nothing a model sends can name another.
    const userId = context.userId;
    if (typeof userId !== "string" || userId.trim().length === 0) {
      return this.refuse("UNAUTHENTICATED", "You need to be signed in to change a to-do.");
    }

    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) return this.refuse("INVALID_INPUT", "Say which to-do, by its id. Look it up with tasks.list first if you do not have it.");
    if (!TASK_ID.test(taskId)) return this.refuse("INVALID_INPUT", "That is not a valid to-do id. Use the id tasks.list returned, not the title.");

    // A field is "given" only when it is present and not null: a null is how a
    // model says "I did not mean to send this", and must never clear anything.
    const given = (key: string) => params[key] !== undefined && params[key] !== null;
    const changes: TodoChanges = {};

    if (given("title")) {
      const title = typeof params.title === "string" ? params.title.trim() : "";
      if (!title) return this.refuse("INVALID_INPUT", "A to-do's title cannot be empty.");
      if (title.length > TODO_TITLE_MAX) return this.refuse("INVALID_INPUT", `A to-do's title can be at most ${TODO_TITLE_MAX} characters.`);
      changes.title = title;
    }

    if (given("description")) {
      if (typeof params.description !== "string") return this.refuse("INVALID_INPUT", "description must be text.");
      const description = params.description.trim();
      if (description.length > TODO_DESCRIPTION_MAX) return this.refuse("INVALID_INPUT", `A description can be at most ${TODO_DESCRIPTION_MAX} characters.`);
      changes.description = description.length > 0 ? description : null;
    }

    if (given("priority")) {
      const wanted = typeof params.priority === "string" ? params.priority.trim().toUpperCase() : "";
      if (!(TODO_PRIORITIES as readonly string[]).includes(wanted)) {
        return this.refuse("INVALID_INPUT", `"${String(params.priority).slice(0, 40)}" is not a priority. Use LOW, NORMAL or HIGH.`);
      }
      changes.priority = wanted as TodoPriority;
    }

    if (given("dueAt")) {
      if (typeof params.dueAt !== "string") return this.refuse("INVALID_INPUT", "dueAt must be an ISO 8601 date-time with an offset, or an empty string to clear it.");
      const raw = params.dueAt.trim();
      if (raw === "") {
        changes.dueAt = null;
      } else if (!ISO_WITH_OFFSET.test(raw) || Number.isNaN(Date.parse(raw))) {
        return this.refuse("INVALID_INPUT", "dueAt must be an ISO 8601 date-time with an offset, such as 2026-12-01T09:00:00+05:30.");
      } else {
        changes.dueAt = new Date(raw).toISOString();
      }
    }

    if (given("done")) {
      if (typeof params.done !== "boolean") return this.refuse("INVALID_INPUT", "done must be true (complete) or false (reopen).");
      changes.done = params.done;
    }

    const requested = Object.keys(changes) as Array<keyof TodoChanges>;
    if (requested.length === 0) {
      return this.refuse("INVALID_INPUT", "Nothing to update. Give at least one of: done, title, description, priority, dueAt.");
    }

    // Ownership is established BEFORE anything is written, by reading the row in
    // the caller's own scope. The write below is scoped the same way, so this
    // read is for the answer and the comparison, not the only guard.
    let before: TodoView | null;
    try {
      before = await this.todos.get(userId, taskId);
    } catch {
      return this.refuse("UPDATE_FAILED", "The to-do could not be looked up, so nothing was changed.");
    }
    if (!before) return this.refuse("NOT_FOUND", NOT_FOUND_MESSAGE);

    let written: Awaited<ReturnType<NonNullable<TodoPort["update"]>>>;
    try {
      written = await this.todos.update(userId, taskId, changes);
    } catch {
      return this.refuse("UPDATE_FAILED", "The to-do could not be updated. Nothing was confirmed as changed.");
    }
    if (!written.ok) {
      return written.code === "NOT_FOUND" ? this.refuse("NOT_FOUND", NOT_FOUND_MESSAGE) : this.refuse("UPDATE_FAILED", written.reason);
    }

    // Read back in the same scope, and compare with BOTH what was asked and what
    // was left alone.
    let after: TodoView | null;
    try {
      after = await this.todos.get(userId, taskId);
    } catch {
      after = null;
    }
    if (!after || after.id !== taskId) {
      return this.refuse(
        "NOT_VERIFIED",
        "The update was sent, but reading the to-do back did not confirm it. Do not tell the user it was changed; check their list with tasks.list."
      );
    }

    const wrong: string[] = [];
    if (changes.title !== undefined && after.title !== changes.title) wrong.push("title");
    if (changes.description !== undefined && after.description !== changes.description) wrong.push("description");
    if (changes.priority !== undefined && after.priority !== changes.priority) wrong.push("priority");
    if (changes.dueAt !== undefined && after.dueAt !== changes.dueAt) wrong.push("due date");
    if (changes.done !== undefined && (after.done !== changes.done || after.status !== (changes.done ? "COMPLETED" : "PENDING"))) wrong.push("done");
    // Fields nobody asked to change must be what they were.
    if (changes.title === undefined && after.title !== before.title) wrong.push("title (not requested)");
    if (changes.description === undefined && after.description !== before.description) wrong.push("description (not requested)");
    if (changes.priority === undefined && after.priority !== before.priority) wrong.push("priority (not requested)");
    if (changes.dueAt === undefined && after.dueAt !== before.dueAt) wrong.push("due date (not requested)");
    if (changes.done === undefined && (after.done !== before.done || after.status !== before.status)) wrong.push("done (not requested)");

    if (wrong.length > 0) {
      return this.refuse(
        "NOT_VERIFIED",
        `The to-do was changed, but what is stored does not match the request (${wrong.join(", ")}). It now reads: "${after.title}", priority ${after.priority}, ${after.done ? "done" : "not done"}. Report that, not what was asked for.`
      );
    }

    return this.success(
      {
        verified: true,
        updated: requested,
        task: after,
        note: "Updated and confirmed by reading the to-do back from the store. Report the stored values as shown.",
      },
      { taskId: after.id, readOnly: false }
    );
  }
}

const NOT_FOUND_MESSAGE =
  "No to-do with that id was found on your own task list, or it cannot be changed that way right now (a task that is running cannot be ticked or unticked). Nothing was changed. Use tasks.list to find the right id.";

/**
 * All of them, for registration.
 *
 * Mirrors `createMapsTools` so the container wires ambient capability the same
 * way it wires location capability. `to-do creation` registers only where a
 * `TodoPort` exists, so a deployment without one has no tool a request could
 * reach rather than one that fails. `tasks.update` needs the port's `update`.
 */
export function createAmbientTools(
  weather: WeatherPort,
  market: MarketPort,
  system: SystemPort,
  maps: MapsPort,
  location: CurrentLocationPort,
  tasks: TasksPort,
  todos?: TodoPort
): BaseTool[] {
  return [
    new WeatherCurrentTool(weather, maps, location),
    new MarketQuoteTool(market),
    new SystemStatusTool(system),
    new TimeNowTool(),
    new TasksListTool(tasks),
    ...(todos ? [new TasksCreateTool(todos)] : []),
    ...(todos && typeof todos.update === "function" ? [new TasksUpdateTool(todos as TodoPort & Required<Pick<TodoPort, "update">>)] : []),
  ];
}
