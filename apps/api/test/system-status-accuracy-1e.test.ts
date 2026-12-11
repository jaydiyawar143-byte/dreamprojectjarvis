// ---------------------------------------------------------------------------
// Phase 1E — system.status accuracy.
//
// A chat question has no dashboard behind it, so nothing used to refresh the
// slow tier: disk, GPU and temperature read as "unavailable" because they had
// never been measured, which is a different fact from "this machine has no such
// sensor". And a CPU percentage over a few milliseconds rounded to a confident
// 0%. These tests pin the three-way distinction, the disk's identity, the CPU
// window, and that the tool path takes its own measurement.
//
// `systeminformation` is replaced by a double: no real sensor, WMI or privileged
// call is made.
// ---------------------------------------------------------------------------

import fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const si = vi.hoisted(() => ({
  fsSize: async (): Promise<unknown[]> => [],
  cpuTemperature: async (): Promise<unknown> => ({ main: null }),
  graphics: async (): Promise<unknown> => ({ controllers: [] }),
  networkStats: async (): Promise<unknown[]> => [],
}));

vi.mock("systeminformation", () => ({
  default: {
    fsSize: () => si.fsSize(),
    cpuTemperature: () => si.cpuTemperature(),
    graphics: () => si.graphics(),
    networkStats: () => si.networkStats(),
  },
}));

import {
  __resetSystemMonitor,
  collectFast,
  ensureFresh,
  snapshot,
} from "../src/services/providers/system-monitor.js";
import { createSystemPort, readingFromSnapshot } from "../src/services/ambient-adapter.js";
import { SystemStatusTool } from "@jarvis/tools";

const GB = 1024 ** 3;

function healthyProbes() {
  si.fsSize = async () => [
    { fs: "D:", mount: "D:", size: 100 * GB, used: 10 * GB, use: 10 },
    { fs: "C:", mount: "C:", size: 500 * GB, used: 20 * GB, use: 4 },
  ];
  si.cpuTemperature = async () => ({ main: null });
  si.graphics = async () => ({ controllers: [{ model: "Test GPU", utilizationGpu: null }] });
  si.networkStats = async () => [{ iface: "eth0", rx_sec: 1, tx_sec: 2 }];
}

describe("system.status accuracy", () => {
  beforeEach(() => {
    __resetSystemMonitor();
    healthyProbes();
  });
  afterEach(() => {
    __resetSystemMonitor();
    vi.restoreAllMocks();
  });

  it("refreshes the slow tier for a chat call with no dashboard open", async () => {
    // Before: nothing has measured anything. That is NOT "no sensor".
    const before = snapshot();
    expect(before.disk.value).toBeNull();
    expect(before.disk.state).toBe("not_sampled");

    const result = await createSystemPort().snapshot();
    const disk = result.data!.metrics.find((m) => m.label === "Disk")!;
    expect(disk.value).toBe(4);
    expect(disk.reason).toBeNull();
  }, 15_000);

  it("names the filesystem it measured", async () => {
    const result = await createSystemPort().snapshot();
    const disk = result.data!.metrics.find((m) => m.label === "Disk")!;
    // The largest one — and it says so, and says others are not included.
    expect(disk.detail).toMatch(/C:/);
    expect(disk.detail).toMatch(/largest/i);
    expect(disk.detail).toMatch(/Other drives are not included/);
  }, 15_000);

  it("keeps 'no sensor', 'not measured yet' and 'failed' apart", async () => {
    // Not sampled: never measured.
    expect(snapshot().cpu.temperatureC.state).toBe("not_sampled");

    // Unavailable: measured, and the system exposes nothing.
    await ensureFresh({ maxCpuBaselineAgeMs: Number.MAX_SAFE_INTEGER });
    expect(snapshot().cpu.temperatureC).toMatchObject({ value: null, state: "unavailable" });

    // Failed: the probe threw.
    si.fsSize = async () => {
      throw new Error("wmi down");
    };
    await ensureFresh({ maxSlowAgeMs: -1, maxCpuBaselineAgeMs: Number.MAX_SAFE_INTEGER });
    const disk = snapshot().disk;
    expect(disk).toMatchObject({ value: null, state: "failed" });
    // A failed probe must not blank the others.
    expect(snapshot().network.value).not.toBeNull();
    // And the provider's own words are not exposed.
    expect(JSON.stringify(disk)).not.toMatch(/wmi down/);
  }, 20_000);

  it("does not turn a missing CPU reading into 0%", () => {
    const first = snapshot();
    expect(first.cpu.loadPct.value).toBeNull();
    expect(first.cpu.loadWindowMs).toBeNull();

    const reading = readingFromSnapshot(first);
    const cpu = reading.metrics.find((m) => m.label === "CPU")!;
    expect(cpu.value).toBeNull();
    expect(cpu.value).not.toBe(0);
    expect(cpu.reason).toBeTruthy();
    expect(cpu.state).toBe("not_sampled");
  });

  it("does not take a tiny-window CPU reading when another reader just did", () => {
    collectFast(); // baseline
    const second = collectFast(); // microseconds later
    expect(second.cpuLoadPct.value).toBeNull();
    expect(second.cpuLoadWindowMs).toBeNull();
  });

  it("reports the window a CPU figure averages over", async () => {
    const result = await createSystemPort().snapshot();
    const cpu = result.data!.metrics.find((m) => m.label === "CPU")!;
    expect(cpu.value).not.toBeNull();
    expect(cpu.detail).toMatch(/Average CPU load over the last \d+\.\d s/);
    expect(snapshot().cpu.loadWindowMs).toBeGreaterThanOrEqual(1000);
  }, 15_000);

  it("says memory is whole-system memory, not the API process", () => {
    const memory = readingFromSnapshot(snapshot()).metrics.find((m) => m.label === "Memory")!;
    expect(memory.detail).toMatch(/Whole-system memory/);
    expect(memory.detail).toMatch(/not the memory of the JARVIS process/);
  });

  it("does not infer a container from NODE_ENV", () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = "production";
      delete process.env.JARVIS_IN_CONTAINER;
      const expected = process.platform === "linux" ? fs.existsSync("/.dockerenv") : false;
      expect(snapshot().containerized).toBe(expected);
    } finally {
      process.env = saved;
    }
  });

  it("does not claim laptop hardware when the readings describe a container", () => {
    const container = readingFromSnapshot({ ...snapshot(), containerized: true });
    expect(container.scope).toMatch(/container or virtual machine/);
    expect(container.scope).toMatch(/not necessarily the user's own computer/);
    expect(container.metrics.find((m) => m.label === "Memory")!.detail).toMatch(/container or virtual machine/);

    const host = readingFromSnapshot({ ...snapshot(), containerized: false });
    expect(host.scope).not.toMatch(/user's own computer/);
  });

  it("is what the tool returns to the model, with how to read it", async () => {
    const tool = new SystemStatusTool(createSystemPort());
    const result = await tool.execute({}, { userId: "u1" } as never);
    expect(result.success).toBe(true);
    // Only `data` reaches the model, so the guidance lives inside the reading
    // and the result keeps its `{ system }` shape.
    const data = result.data as { system: { scope: string; howToRead: string } };
    expect(Object.keys(result.data as object)).toEqual(["system"]);
    expect(data.system.scope).toBeTruthy();
    expect(data.system.howToRead).toMatch(/not_sampled/);
    expect(data.system.howToRead).toMatch(/Never say 0 for a null/);
  }, 15_000);
});
