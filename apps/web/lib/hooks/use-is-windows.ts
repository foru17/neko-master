"use client";

import { useHydrated } from "./use-hydrated";

export function useIsWindows(): boolean {
  return useHydrated() && window.navigator.userAgent.toLowerCase().includes("windows");
}
