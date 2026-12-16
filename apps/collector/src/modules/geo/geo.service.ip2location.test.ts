import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../../__tests__/helpers.js";
import type { StatsDatabase } from "../db/db.js";
import { GeoIPService } from "./geo.service.js";

describe("GeoIPService with IP2Location.io as the online API", () => {
  let db: StatsDatabase;
  let cleanup: () => void;
  const originalEnv = {
    GEOIP_LOOKUP_PROVIDER: process.env.GEOIP_LOOKUP_PROVIDER,
    GEOIP_ONLINE_API_URL: process.env.GEOIP_ONLINE_API_URL,
    GEOIP_IP2LOCATION_API_KEY: process.env.GEOIP_IP2LOCATION_API_KEY,
  };

  const restore = (name: keyof typeof originalEnv) => {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  };

  const mockFetch = (status: number, body: unknown) => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  beforeEach(() => {
    process.env.GEOIP_LOOKUP_PROVIDER = "online";
    process.env.GEOIP_ONLINE_API_URL = "https://api.ip2location.io/";
    delete process.env.GEOIP_IP2LOCATION_API_KEY;
    ({ db, cleanup } = createTestDatabase());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    restore("GEOIP_LOOKUP_PROVIDER");
    restore("GEOIP_ONLINE_API_URL");
    restore("GEOIP_IP2LOCATION_API_KEY");
  });

  it("maps an IP2Location.io answer onto the stored location fields", async () => {
    const fetchMock = mockFetch(200, {
      ip: "8.8.8.8",
      country_code: "US",
      country_name: "United States of America",
      region_name: "California",
      city_name: "Mountain View",
      latitude: 37.38605,
      longitude: -122.08385,
      zip_code: "94043",
      time_zone: "-08:00",
      asn: "15169",
      as: "Google LLC",
      is_proxy: false,
    });

    const geo = await new GeoIPService(db).getGeoLocation("8.8.8.8");

    expect(geo).toEqual({
      country: "US",
      country_name: "United States of America",
      city: "Mountain View",
      asn: "AS15169",
      as_name: "Google LLC",
      as_domain: "",
      continent: "Unknown",
      continent_name: "Unknown",
    });
    expect(db.getIPGeolocation("8.8.8.8")?.asn).toBe("AS15169");

    const [url, init] = fetchMock.mock.calls[0];
    const requested = new URL(String(url));
    expect(requested.hostname).toBe("api.ip2location.io");
    expect(requested.searchParams.get("ip")).toBe("8.8.8.8");
    expect(requested.searchParams.has("meituan")).toBe(false);
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("sends the optional key as a bearer token", async () => {
    process.env.GEOIP_IP2LOCATION_API_KEY = "test-key";
    const fetchMock = mockFetch(200, {
      ip: "1.1.1.1",
      country_code: "AU",
      country_name: "Australia",
      city_name: "Brisbane",
      asn: "13335",
      as: "CloudFlare Inc",
    });

    await new GeoIPService(db).getGeoLocation("1.1.1.1");

    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
  });

  it("does not send the key to other online APIs", async () => {
    process.env.GEOIP_IP2LOCATION_API_KEY = "test-key";
    process.env.GEOIP_ONLINE_API_URL = "https://api.ipinfo.es/ipinfo";
    const fetchMock = mockFetch(200, {
      country: "US",
      country_name: "United States",
      city: "",
      asn: "AS15169",
      as_name: "Google LLC",
      as_domain: "google.com",
      continent: "NA",
      continent_name: "North America",
    });

    const geo = await new GeoIPService(db).getGeoLocation("8.8.4.4");

    expect(geo?.continent).toBe("NA");
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(String(url)).searchParams.get("meituan")).toBe("false");
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("treats an error answer as a failed lookup and stores nothing", async () => {
    mockFetch(200, { error: { error_code: 10001, error_message: "Invalid IP address." } });

    const geo = await new GeoIPService(db).getGeoLocation("9.9.9.9");

    expect(geo).toBeNull();
    expect(db.getIPGeolocation("9.9.9.9")).toBeFalsy();
  });

  it("treats an answer without a country as a failed lookup", async () => {
    mockFetch(200, { ip: "9.9.9.10", country_code: null, city_name: null, asn: null, as: null });

    const geo = await new GeoIPService(db).getGeoLocation("9.9.9.10");

    expect(geo).toBeNull();
    expect(db.getIPGeolocation("9.9.9.10")).toBeFalsy();
  });
});
