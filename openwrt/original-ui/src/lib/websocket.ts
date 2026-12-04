// The OpenWrt dashboard refreshes the original components through their HTTP fallback.
export function useStatsWebSocket(_options: unknown): { status: string } {
  return { status: "disconnected" };
}
