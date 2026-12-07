import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrafficTrendSeries } from "@neko-master/shared";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-error";
import { api } from "@/lib/api";
import { useDeviceTrafficTrend } from "./use-devices";

vi.mock("@tanstack/react-query", () => ({ useQuery: vi.fn(), keepPreviousData: (data: unknown) => data }));
vi.mock("@/lib/api", () => ({ api: { getDeviceTrafficTrend: vi.fn() } }));

const series: TrafficTrendSeries = {
  points: [{ time: "2026-10-01T10:00:00", upload: 3600, download: 7200 }],
  bucketMinutes: 60,
};

// Capture the actual hook options without a DOM; React Query supplies data.
function run() {
  // useQuery is mocked here; this test inspects the hook's query options.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const result = useDeviceTrafficTrend({
    sourceIP: "10.0.0.1", activeBackendId: 1,
    range: { start: "2026-10-01T10:00:00Z", end: "2026-10-01T10:59:00Z" },
  });
  const options = vi.mocked(useQuery).mock.calls[0][0] as unknown as {
    placeholderData: (data: TrafficTrendSeries, query: { queryKey: unknown[] }) => TrafficTrendSeries | undefined;
    retry: (count: number, error: Error) => boolean;
    queryFn: () => Promise<TrafficTrendSeries & { rangeEnd: string }>;
  };
  return { result, options };
}

describe("device trend identity and metadata", () => {
  beforeEach(() => {
    vi.mocked(useQuery).mockReset();
    vi.mocked(useQuery).mockReturnValue({ data: series } as ReturnType<typeof useQuery>);
  });

  it("uses the response width rather than the one-minute request", () => {
    const { result } = run();
    expect(result.bucketMinutes).toBe(60);
    expect(result.data).toEqual(series.points);
    expect(result.data![0].upload / (result.bucketMinutes * 60)).toBe(1);
  });

  it("keeps the complete previous response only for the same device and backend", () => {
    const { options } = run();
    const previous = (sourceIP: string, backendId: number) => ({
      queryKey: ["stats", "device-traffic-trend", { sourceIP, backendId }],
    });
    expect(options.placeholderData(series, previous("10.0.0.1", 1))).toBe(series);
    expect(options.placeholderData(series, previous("10.0.0.2", 1))).toBeUndefined();
    expect(options.placeholderData(series, previous("10.0.0.1", 2))).toBeUndefined();
  });

  it("keeps the inclusive range end with its series for speed rendering", async () => {
    vi.mocked(api.getDeviceTrafficTrend).mockResolvedValue(series);
    const { options } = run();
    const response = await options.queryFn();
    expect(response.rangeEnd).toBe("2026-10-01T11:00:00.000Z");
    expect(response.bucketMinutes).toBe(60);
  });

  it("does not automatically retry unsupported precision", () => {
    const { options } = run();
    expect(options.retry(0, new ApiError("precision", 422))).toBe(false);
    expect(options.retry(0, new Error("network"))).toBe(true);
  });
});
