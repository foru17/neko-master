import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createApp } from "./app.js";
import { createTestDatabase } from "../../__tests__/helpers.js";
import { realtimeStore } from "../realtime/realtime.store.js";
import type { StatsDatabase } from "../db/db.js";

// A ClickHouse writer whose traffic write stays pending until the test settles
// it, so a backend clear can land while a flush is awaiting ClickHouse.
const { pendingWriter, settle } = vi.hoisted(() => {
  let rejectWrite: ((err: Error) => void) | undefined;
  return {
    pendingWriter: {
      isEnabled: () => true,
      isHealthy: () => true,
      writeTrafficBatch: () => new Promise<never>((_, reject) => { rejectWrite = reject; }),
      writeCountryBatch: () => Promise.resolve(),
    },
    settle: {
      fail: () => rejectWrite?.(new Error("ClickHouse unreachable")),
      started: () => rejectWrite !== undefined,
    },
  };
});

vi.mock("../clickhouse/clickhouse.writer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../clickhouse/clickhouse.writer.js")>();
  return { ...actual, getClickHouseWriter: () => pendingWriter };
});

describe("Agent flush racing a backend clear", () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  let backendId: number;
  let app: FastifyInstance & { clearAgentRuntimeState: (id?: number) => void };
  const AGENT_TOKEN = "secret-agent-token";
  const originalChOnly = process.env.CH_ONLY_MODE;

  beforeEach(async () => {
    process.env.CH_ONLY_MODE = "1";
    ({ db, cleanup } = createTestDatabase());
    backendId = db.createBackend({ name: "agent-backend", url: "agent://test", token: AGENT_TOKEN, type: "clash" });
    db.setActiveBackend(backendId);
    app = (await createApp({ port: 0, db, realtimeStore, logger: false, autoListen: false })) as typeof app;
  });

  afterEach(() => {
    realtimeStore.clearBackend(backendId);
    cleanup();
    if (originalChOnly === undefined) delete process.env.CH_ONLY_MODE;
    else process.env.CH_ONLY_MODE = originalChOnly;
  });

  it("does not write the old snapshot back after the backend was cleared", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/agent/report",
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
      payload: {
        backendId,
        agentId: "test-agent",
        protocolVersion: 1,
        requestId: "req-race-1",
        updates: [{
          domain: "example.com", ip: "1.2.3.4", chains: ["ProxyA", "RuleA"], rule: "DOMAIN-SUFFIX",
          rulePayload: "example.com", upload: 1000, download: 2000, connections: 1,
          sourceIP: "192.168.1.10", timestampMs: Date.now(),
        }],
      },
    });
    expect(response.statusCode).toBe(200);

    // Closing flushes the buffer; the ClickHouse write is now pending.
    const closing = app.close();
    await vi.waitFor(() => expect(settle.started()).toBe(true));

    // The backend is cleared while the flush awaits ClickHouse, then the write fails.
    app.clearAgentRuntimeState(backendId);
    settle.fail();
    await closing;

    // Without the guard the SQLite fallback would restore the cleared traffic.
    expect(db.getDomainStats(backendId, 10)).toEqual([]);
  });
});
