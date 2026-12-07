import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api, type TimeRange } from "@/lib/api";
import {
  getDevicesQueryKey,
  getDeviceDomainsQueryKey,
  getDeviceIPsQueryKey,
  getDeviceTrafficTrendQueryKey,
} from "@/lib/stats-query-keys";
import { keepPreviousByIdentity } from "@/lib/query-placeholder";
import { QUERY_CONFIG } from "@/lib/query-config";
import { ApiError } from "@/lib/api-error";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function getMinuteBucket(durationMs: number): number {
  if (durationMs <= 2 * 60 * 60 * 1000) return 1;
  if (durationMs <= 6 * 60 * 60 * 1000) return 2;
  if (durationMs <= 12 * 60 * 60 * 1000) return 5;
  return 10;
}

interface UseDevicesOptions {
  activeBackendId?: number;
  limit?: number;
  range?: TimeRange;
  enabled?: boolean;
}

export function useDevices({
  activeBackendId,
  limit = QUERY_CONFIG.LIMIT.DEFAULT,
  range,
  enabled = true,
}: UseDevicesOptions) {
  return useQuery({
    queryKey: getDevicesQueryKey(activeBackendId, limit, range),
    queryFn: () => api.getDevices(activeBackendId, limit, range),
    enabled: !!activeBackendId && enabled,
    placeholderData: keepPreviousData,
    staleTime: QUERY_CONFIG.STALE_TIME.REALTIME,
  });
}

interface UseDeviceDetailOptions {
  sourceIP?: string;
  activeBackendId?: number;
  range?: TimeRange;
  enabled?: boolean;
}

export function useDeviceDomains({
  sourceIP,
  activeBackendId,
  range,
  enabled = true,
}: UseDeviceDetailOptions) {
  return useQuery({
    queryKey: getDeviceDomainsQueryKey(sourceIP ?? null, activeBackendId, range),
    queryFn: () => {
      if (!sourceIP || !activeBackendId) throw new Error("Missing params");
      return api.getDeviceDomains(sourceIP, activeBackendId, range);
    },
    enabled: !!activeBackendId && !!sourceIP && enabled,
    placeholderData: (previousData, previousQuery) =>
      keepPreviousByIdentity(previousData, previousQuery, {
        sourceIP: sourceIP ?? "",
        backendId: activeBackendId ?? null,
      }),
  });
}

export function useDeviceIPs({
  sourceIP,
  activeBackendId,
  range,
  enabled = true,
}: UseDeviceDetailOptions) {
  return useQuery({
    queryKey: getDeviceIPsQueryKey(sourceIP ?? null, activeBackendId, range),
    queryFn: () => {
      if (!sourceIP || !activeBackendId) throw new Error("Missing params");
      return api.getDeviceIPs(sourceIP, activeBackendId, range);
    },
    enabled: !!activeBackendId && !!sourceIP && enabled,
    placeholderData: (previousData, previousQuery) =>
      keepPreviousByIdentity(previousData, previousQuery, {
        sourceIP: sourceIP ?? "",
        backendId: activeBackendId ?? null,
      }),
  });
}

interface UseDeviceTrafficTrendOptions {
  sourceIP?: string;
  activeBackendId?: number;
  range?: TimeRange;
  enabled?: boolean;
  refetchInterval?: number | false;
}

export function useDeviceTrafficTrend({
  sourceIP,
  activeBackendId,
  range,
  enabled = true,
  refetchInterval,
}: UseDeviceTrafficTrendOptions) {
  let granularity: "minute" | "day" = "minute";
  let bucketMinutes = 1;
  let tzOffsetMinutes: number | undefined;
  let minutes = 30;
  let hasRange = false;

  if (range?.start && range?.end) {
    const startMs = new Date(range.start).getTime();
    const endMs = new Date(range.end).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      hasRange = true;
      const durationMs = Math.max(60 * 1000, endMs - startMs);
      granularity = durationMs > ONE_DAY_MS ? "day" : "minute";
      bucketMinutes = granularity === "day" ? 24 * 60 : getMinuteBucket(durationMs);
      tzOffsetMinutes = granularity === "day" ? -new Date().getTimezoneOffset() : undefined;
      minutes = Math.max(1, Math.ceil(durationMs / 60_000));
    }
  }

  const query = useQuery({
    queryKey: getDeviceTrafficTrendQueryKey(
      sourceIP ?? null,
      activeBackendId,
      minutes,
      bucketMinutes,
      range,
      tzOffsetMinutes,
    ),
    queryFn: async () => {
      if (!sourceIP || !activeBackendId || !hasRange || !range?.start || !range?.end) {
        throw new Error("Missing params");
      }
      const series = await api.getDeviceTrafficTrend(
        sourceIP,
        activeBackendId,
        minutes,
        bucketMinutes,
        { start: range.start, end: range.end },
        tzOffsetMinutes,
      );
      return {
        ...series,
        // The endpoint includes the end minute. Preserve its exclusive end
        // with cached points so speed mode recognizes the last complete hour.
        rangeEnd: new Date(Math.floor(new Date(range.end).getTime() / 60_000) * 60_000 + 60_000).toISOString(),
      };
    },
    enabled: !!activeBackendId && !!sourceIP && hasRange && enabled,
    placeholderData: (previousData, previousQuery) =>
      keepPreviousByIdentity(previousData, previousQuery, {
        sourceIP: sourceIP ?? "",
        backendId: activeBackendId ?? null,
      }),
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status === 422) && failureCount < 2,
    staleTime: QUERY_CONFIG.STALE_TIME.REALTIME,
    refetchInterval,
  });

  return {
    ...query,
    data: query.data?.points,
    granularity: query.data
      ? (query.data.bucketMinutes >= 1440 ? "day" as const : "minute" as const)
      : granularity,
    bucketMinutes: query.data?.bucketMinutes ?? bucketMinutes,
    rangeEnd: query.data?.rangeEnd ?? range?.end,
  };
}
