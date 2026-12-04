export type FaviconProvider = "off";

const settings = { faviconProvider: "off" as const };

export function useSettings() {
  return { settings };
}

export function getFaviconUrl(_domain: string, _provider: FaviconProvider) {
  return "";
}
