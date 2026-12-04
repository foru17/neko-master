import type { SurgeRequestsData } from "@neko-master/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { StatsDatabase } from "../db/db.js";
import { realtimeStore } from "../realtime/realtime.store.js";
import { createSurgeCollector } from "./surge.collector.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("counts completed requests once while listed and releases their IDs after eviction", async () => {
  vi.useFakeTimers();
  const fakeDb = new Proxy({}, { get: () => vi.fn() }) as StatsDatabase;
  const collector = createSurgeCollector(fakeDb, "http://surge.test");
  const record = vi.spyOn(realtimeStore, "recordTraffic").mockImplementation(() => {});
  const traffic = () => record.mock.calls.map(([, { upload, download }, connections]) =>
    [upload, download, connections]);
  const { onData } = collector as unknown as { onData: (data: SurgeRequestsData) => void };
  const request = {
    id: "tracked", time: Date.now(), startDate: Date.now() / 1000,
    policyName: "Proxy", originalPolicyName: "Proxy", rule: "FINAL", processPath: "",
    remoteHost: "example.com", outBytes: 10, inBytes: 20,
  };
  const done = { ...request, completed: true, outBytes: 15, inBytes: 30 };
  const firstSeenCompleted = { ...done, id: "new", outBytes: 7, inBytes: 8 };

  try {
    onData({ requests: [request] });
    onData({ requests: [{ ...request, outBytes: 12 }] });
    onData({ requests: [done] });
    // Keep successful snapshots arriving across both the 5-minute TTL and
    // the 2-minute cleanup ticks. A polling outage freezes the expiry clock.
    for (let minute = 0; minute < 8; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      onData({ requests: [done] });
    }
    onData({ requests: [done, firstSeenCompleted] });
    onData({ requests: [done, firstSeenCompleted] });
    expect(traffic()).toEqual([
      [10, 20, 1],
      [2, 0, 0],
      [3, 10, 0],
      [7, 8, 1],
    ]);

    // After the IDs leave recent and age out, a new request can reuse one
    // even with identical byte counters.
    onData({ requests: [] });
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    onData({ requests: [] });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    record.mockClear();
    onData({ requests: [{ ...done, startDate: Date.now() / 1000, time: Date.now() }] });
    expect(traffic()).toEqual([[15, 30, 1]]);
  } finally {
    collector.stop();
  }
});
