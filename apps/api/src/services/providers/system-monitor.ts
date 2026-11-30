// ---------------------------------------------------------------------------
// V3 — real host metrics.
//
// TWO TIERS, and the split is measured rather than guessed. Profiling
// `systeminformation` on the target machine (Windows, after warm-up) gave:
//
//   currentLoad        0ms     <- CPU, cached delta
//   time              46ms
//   mem              511ms
//   fsSize           517ms
//   cpuTemperature   663ms
//   graphics        3058ms     <- WMI
//   networkStats    3403ms     <- WMI
//
// A one-second stream that called all of them would spend most of every second
// blocked in WMI and would fall progressively further behind. So the fast tier
// (CPU, memory, uptime) streams every second, and the slow tier (network, disk,
// GPU, temperature) refreshes on a much longer interval and is merged in.
//
// NOTHING IS INVENTED. On the target hardware — Intel UHD integrated graphics on
// Windows — CPU temperature, GPU utilisation, GPU memory and GPU temperature all
// come back null, because the OS exposes no sensor for them without a kernel
// driver. Those are reported as `null` with a stated reason, never as 0. A
// zeroed temperature reads as "cold and fine", which is the opposite of "no
// sensor".
//
// SECURITY. This reads counters only. There is no command execution, no process
// list, no file enumeration, and nothing here takes input from the client — so
// there is no argument to inject. It reports the machine the API runs on, which
// in Docker is the CONTAINER, not the host; the route says so.
// ---------------------------------------------------------------------------

import fs from "fs";
import os from "os";

/**
 * Why a metric has no value. Three different facts that must never be merged:
 *   unavailable  the system exposes no such sensor (a real, final answer)
 *   not_sampled  nothing has measured it yet (an answer that will change)
 *   failed       a measurement was attempted and did not complete
 */
export type MetricState = "unavailable" | "not_sampled" | "failed";

/** A metric that may genuinely not exist on this machine. */
export interface Maybe<T> {
  value: T | null;
  /** Why it is null. Absent when a value is present. */
  reason?: string;
  /** Which kind of "no value" this is. Absent when a value is present. */
  state?: MetricState;
}

export interface SystemSnapshot {
  at: string;
  cpu: {
    /**
     * Null until a second sample exists. Load is a DELTA between two tick
     * readings, so the first one genuinely has no answer — and 0 would read as
     * "idle", which is a different claim entirely.
     */
    loadPct: Maybe<number>;
    /**
     * How long the figure averages over, in milliseconds: the time between the
     * two tick readings it was computed from. Null when there is no figure. A
     * load percentage is an average over this window, not an instant.
     */
    loadWindowMs: number | null;
    cores: number;
    model: string;
    temperatureC: Maybe<number>;
  };
  memory: {
    usedPct: number;
    usedBytes: number;
    totalBytes: number;
    availableBytes: number;
  };
  gpu: {
    model: Maybe<string>;
    utilizationPct: Maybe<number>;
    memoryUsedMB: Maybe<number>;
    temperatureC: Maybe<number>;
  };
  /** The ONE filesystem measured: the largest. `mount` names it. */
  disk: Maybe<{ usedPct: number; usedBytes: number; totalBytes: number; mount: string; filesystem: string | null }>;
  network: Maybe<{ rxBytesPerSec: number; txBytesPerSec: number; iface: string }>;
  uptimeSeconds: number;
  /** True when the metrics describe a container rather than the host. */
  containerized: boolean;
}

const NOT_SUPPORTED = "No sensor is exposed by this system";

/**
 * `systeminformation` is loaded lazily and optionally.
 *
 * It is a native-ish dependency that shells out to WMI on Windows. If it is
 * missing or throws on this platform, the monitor degrades to the Node `os`
 * built-ins (CPU, memory, uptime) rather than taking the API down — those are
 * the metrics most people look at anyway.
 */
type SiModule = typeof import("systeminformation");
let siPromise: Promise<SiModule | null> | null = null;

function loadSi(): Promise<SiModule | null> {
  if (!siPromise) {
    siPromise = import("systeminformation")
      .then((m) => (m as unknown as { default?: SiModule }).default ?? m)
      .catch(() => null);
  }
  return siPromise;
}

/**
 * Whether this process runs in a container, used only to label the snapshot.
 *
 * Decided from facts about the container itself — the flag the deployment sets,
 * or Docker's own marker file — never from NODE_ENV, which says "production"
 * for a process running directly on a host too. When neither fact is present
 * the answer is false, which claims nothing about a VM.
 */
function detectContainer(): boolean {
  if (process.env.JARVIS_IN_CONTAINER === "true") return true;
  if (process.platform === "linux") {
    try {
      return fs.existsSync("/.dockerenv");
    } catch {
      return false;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Fast tier — safe to call every second.
// ---------------------------------------------------------------------------

interface FastMetrics {
  cpuLoadPct: Maybe<number>;
  cpuLoadWindowMs: number | null;
  memory: SystemSnapshot["memory"];
  uptimeSeconds: number;
}

/**
 * CPU load from raw counters.
 *
 * Node's `os.cpus()` reports cumulative ticks, so load is the DELTA between two
 * samples. `os.loadavg()` is not used: it is meaningless on Windows (always 0)
 * and is a run-queue length rather than a utilisation percentage anywhere else.
 *
 * ONE baseline is shared by every caller (the dashboard stream, the route, the
 * system.status tool). A caller arriving within MIN_CPU_WINDOW_MS of the last
 * measurement does NOT take a new, tiny-window reading and does NOT move the
 * baseline: it is handed the last real figure with the window it covered.
 * Otherwise two readers a few milliseconds apart would reset each other's
 * baseline and the answer would be a rounded "0%" over a window too short to
 * mean anything.
 */
const MIN_CPU_WINDOW_MS = 1000;

let cpuBaseline: { at: number; idle: number; total: number } | null = null;
let lastCpuLoad: { value: number; windowMs: number } | null = null;

const CPU_MEASURING: Maybe<number> = { value: null, reason: "Measuring — needs a second sample", state: "not_sampled" };

function cpuLoad(): { load: Maybe<number>; windowMs: number | null } {
  const ticks = sampleCpuTicks();
  const at = Date.now();

  // No baseline yet: nothing to diff against, and 0 would read as "idle".
  if (!cpuBaseline) {
    cpuBaseline = { at, ...ticks };
    return { load: CPU_MEASURING, windowMs: null };
  }

  if (at - cpuBaseline.at < MIN_CPU_WINDOW_MS) {
    return lastCpuLoad
      ? { load: { value: lastCpuLoad.value }, windowMs: lastCpuLoad.windowMs }
      : { load: CPU_MEASURING, windowMs: null };
  }

  const idleDelta = ticks.idle - cpuBaseline.idle;
  const totalDelta = ticks.total - cpuBaseline.total;
  if (totalDelta <= 0) return { load: CPU_MEASURING, windowMs: null };

  const windowMs = at - cpuBaseline.at;
  const value = Math.min(100, Math.max(0, Math.round((1 - idleDelta / totalDelta) * 100)));
  cpuBaseline = { at, ...ticks };
  lastCpuLoad = { value, windowMs };
  return { load: { value }, windowMs };
}

function sampleCpuTicks(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const kind of Object.keys(cpu.times) as Array<keyof typeof cpu.times>) {
      total += cpu.times[kind];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

export function collectFast(): FastMetrics {
  const total = os.totalmem();
  const free = os.freemem();
  const used = total - free;
  const cpu = cpuLoad();

  return {
    cpuLoadPct: cpu.load,
    cpuLoadWindowMs: cpu.windowMs,
    memory: {
      usedPct: total > 0 ? Math.round((used / total) * 100) : 0,
      usedBytes: used,
      totalBytes: total,
      availableBytes: free,
    },
    uptimeSeconds: Math.round(os.uptime()),
  };
}

// ---------------------------------------------------------------------------
// Slow tier — WMI-backed, refreshed on a long interval.
// ---------------------------------------------------------------------------

interface SlowMetrics {
  cpuTemperatureC: Maybe<number>;
  gpu: SystemSnapshot["gpu"];
  disk: SystemSnapshot["disk"];
  network: SystemSnapshot["network"];
}

/**
 * Before the first measurement every slow metric is NOT SAMPLED — which is a
 * different fact from "this machine has no such sensor". Reporting the former
 * as the latter is how a chat answer said "disk unavailable" simply because no
 * dashboard had ever been open to trigger a refresh.
 */
const NOT_SAMPLED = "Not measured yet";
const SAMPLE_FAILED = "The measurement was attempted and did not complete";

function notSampled<T>(): Maybe<T> {
  return { value: null, reason: NOT_SAMPLED, state: "not_sampled" };
}
function failed<T>(reason = SAMPLE_FAILED): Maybe<T> {
  return { value: null, reason, state: "failed" };
}
function unavailable<T>(reason = NOT_SUPPORTED): Maybe<T> {
  return { value: null, reason, state: "unavailable" };
}

const EMPTY_SLOW: SlowMetrics = {
  cpuTemperatureC: notSampled(),
  gpu: {
    model: notSampled(),
    utilizationPct: notSampled(),
    memoryUsedMB: notSampled(),
    temperatureC: notSampled(),
  },
  disk: notSampled(),
  network: notSampled(),
};

let slowCache: SlowMetrics = EMPTY_SLOW;
/** When the slow tier last COMPLETED a pass (ms since epoch), or null if it never has. */
let slowSampledAt: number | null = null;
let slowInFlight: Promise<void> | null = null;

/** `null` from the library means "no sensor", which is not the same as 0. */
function maybeNumber(value: unknown, reason = NOT_SUPPORTED): Maybe<number> {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? { value }
    : unavailable(reason);
}

export async function refreshSlow(): Promise<void> {
  // Overlapping refreshes would queue WMI calls behind each other; one at a
  // time is both sufficient and much cheaper.
  if (slowInFlight) return slowInFlight;

  slowInFlight = (async () => {
    const si = await loadSi();
    if (!si) {
      // The library could not be loaded: every slow probe FAILED, which is not
      // the same as the machine having no sensors.
      const reason = "Sensor library unavailable";
      slowCache = {
        cpuTemperatureC: failed(reason),
        gpu: { model: failed(reason), utilizationPct: failed(reason), memoryUsedMB: failed(reason), temperatureC: failed(reason) },
        disk: failed(reason),
        network: failed(reason),
      };
      slowSampledAt = Date.now();
      return;
    }

    // Settled, not all: one failing probe must not blank the others.
    const [temp, gfx, fsRes, net] = await Promise.allSettled([
      si.cpuTemperature(),
      si.graphics(),
      si.fsSize(),
      si.networkStats(),
    ]);

    const next: SlowMetrics = {
      cpuTemperatureC: temp.status === "fulfilled" ? maybeNumber(temp.value?.main) : failed(),
      gpu:
        gfx.status === "fulfilled"
          ? (() => {
              // Only the FIRST controller is read: on a machine with an
              // integrated and a discrete GPU that may not be the one in use.
              const controller = gfx.value?.controllers?.[0];
              return {
                model: controller?.model ? { value: controller.model } : unavailable<string>(),
                utilizationPct: maybeNumber(controller?.utilizationGpu),
                memoryUsedMB: maybeNumber(controller?.memoryUsed),
                temperatureC: maybeNumber(controller?.temperatureGpu),
              };
            })()
          : { model: failed(), utilizationPct: failed(), memoryUsedMB: failed(), temperatureC: failed() },
      disk: failed(),
      network: failed(),
    };

    if (fsRes.status === "fulfilled") {
      next.disk = unavailable("No filesystem was reported");
      if (Array.isArray(fsRes.value) && fsRes.value.length > 0) {
        // The largest filesystem is the one a person means by "my disk".
        const biggest = [...fsRes.value].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
        if (biggest && biggest.size > 0) {
          next.disk = {
            value: {
              usedPct: Math.round(biggest.use ?? 0),
              usedBytes: biggest.used ?? 0,
              totalBytes: biggest.size,
              mount: biggest.mount ?? biggest.fs ?? "/",
              filesystem: biggest.fs ?? null,
            },
          };
        }
      }
    }

    if (net.status === "fulfilled") {
      next.network = unavailable("No network interface was reported");
      const primary = Array.isArray(net.value) ? net.value[0] : undefined;
      if (primary) {
        next.network = {
          value: {
            // The library reports per-second rates already; negative values
            // appear on the first sample and mean "no baseline yet".
            rxBytesPerSec: Math.max(0, Math.round(primary.rx_sec ?? 0)),
            txBytesPerSec: Math.max(0, Math.round(primary.tx_sec ?? 0)),
            iface: primary.iface ?? "unknown",
          },
        };
      }
    }

    slowCache = next;
    slowSampledAt = Date.now();
  })();

  try {
    await slowInFlight;
  } finally {
    slowInFlight = null;
  }
}

// ---------------------------------------------------------------------------

let cpuModel: string | null = null;

// Take a baseline as soon as this module loads, so the first HTTP request a
// second or more later already has two samples to diff and can report a real
// number instead of "measuring".
cpuBaseline = { at: Date.now(), ...sampleCpuTicks() };

export function snapshot(): SystemSnapshot {
  const fast = collectFast();
  if (cpuModel === null) cpuModel = os.cpus()[0]?.model ?? "Unknown CPU";

  return {
    at: new Date().toISOString(),
    cpu: {
      loadPct: fast.cpuLoadPct,
      loadWindowMs: fast.cpuLoadWindowMs,
      cores: os.cpus().length,
      model: cpuModel,
      temperatureC: slowCache.cpuTemperatureC,
    },
    memory: fast.memory,
    gpu: slowCache.gpu,
    disk: slowCache.disk,
    network: slowCache.network,
    uptimeSeconds: fast.uptimeSeconds,
    containerized: detectContainer(),
  };
}

/** Discards the CPU baseline. Tests need a deterministic starting point. */
export function __resetSystemMonitor(): void {
  cpuBaseline = null;
  lastCpuLoad = null;
  slowCache = EMPTY_SLOW;
  slowSampledAt = null;
  cpuModel = null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Makes the readings a CALLER WITHOUT A DASHBOARD asks for honest.
 *
 * The slow tier is otherwise refreshed only while a dashboard is subscribed or
 * its route is hit, so a chat question with no dashboard open would read an
 * empty cache and report disk, GPU and temperature as missing. This refreshes
 * the slow tier through the SAME single-flight `refreshSlow` (a refresh already
 * running is joined, never duplicated) when it has never completed or is older
 * than `maxSlowAgeMs`, and takes a CPU reading over a real ~1 s window when the
 * shared baseline is stale. Both run together, are bounded by `slowTimeoutMs`,
 * and never throw: whatever could not be measured stays reported as such.
 */
export async function ensureFresh(
  options: { maxSlowAgeMs?: number; slowTimeoutMs?: number; maxCpuBaselineAgeMs?: number } = {}
): Promise<void> {
  const { maxSlowAgeMs = 30_000, slowTimeoutMs = 8_000, maxCpuBaselineAgeMs = 5_000 } = options;

  const slow = async () => {
    if (slowSampledAt !== null && Date.now() - slowSampledAt <= maxSlowAgeMs) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        refreshSlow(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, slowTimeoutMs);
        }),
      ]);
    } catch {
      // A failed probe is recorded by refreshSlow itself; nothing to add.
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const cpu = async () => {
    if (cpuBaseline && lastCpuLoad && Date.now() - cpuBaseline.at <= maxCpuBaselineAgeMs) return;
    cpuLoad(); // (re)sets the shared baseline
    await sleep(MIN_CPU_WINDOW_MS + 100);
    cpuLoad(); // a real ~1 s window, stored for every reader
  };

  await Promise.all([slow(), cpu()]);
}
