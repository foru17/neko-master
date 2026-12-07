import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import messages from "@/messages/en.json";
import { TrafficTrendChart } from "./trend-chart";

function render(props: Partial<React.ComponentProps<typeof TrafficTrendChart>> = {}) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TrafficTrendChart data={[]} granularity="minute" {...props} />
    </NextIntlClientProvider>,
  );
}

describe("traffic trend request states", () => {
  it("shows a skeleton only during the initial request", () => {
    expect(render({ isLoading: true })).toContain("animate-pulse");
    const empty = render();
    expect(empty).toContain(messages.trend.noData);
    expect(empty).not.toContain("animate-pulse");
  });

  it("shows failed first requests with a retry action", () => {
    const html = render({ errorKind: "request", onRetry: () => {} });
    expect(html).toContain(messages.trend.loadError);
    expect(html).toContain(messages.trend.retry);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("animate-pulse");
  });

  it("explains unavailable historical precision instead of showing an empty chart", () => {
    const html = render({ errorKind: "precision", onRetry: () => {} });
    expect(html).toContain(messages.trend.precisionHint);
    expect(html).not.toContain("animate-pulse");
  });

  it("shows refresh errors even when cached data exists", () => {
    expect(render({
      data: [{ time: "2026-10-08T10:00:00", upload: 1, download: 2 }],
      errorKind: "request", onRetry: () => {},
    })).toContain(messages.trend.loadError);
  });
});
