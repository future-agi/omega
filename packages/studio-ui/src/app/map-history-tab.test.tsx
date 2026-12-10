import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { MapHead } from "./MapHead.js";
import { ViewToggle } from "./ViewToggle.js";

const head = (history: { shown: boolean; toggle: () => void } | undefined, timing = { shown: false, toggle: () => undefined }) => renderToStaticMarkup(
  <MapHead back={undefined} where="Step 2 of 4" preview={false} timing={timing} history={history} mode={undefined} closeSheet={undefined} side={null} />);
const css = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

describe("the History choice", () => {
  it("sits in the map's header in one control with Map and Timing, in plain sight", () => {
    const html = head({ shown: false, toggle: () => undefined });
    expect(html.match(/role="radiogroup"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="map-timing-toggle"');
    expect(html).toMatch(/data-testid="map-history-tab"[^>]*>History</);
    expect(html).toMatch(/aria-checked="true" tabindex="0" data-view="map"/);
    expect(html).not.toContain("<button");
  });

  it("marks History as the shown one while its drawer is open, and Map and Timing as not", () => {
    const html = head({ shown: true, toggle: () => undefined });
    expect(html).toMatch(/aria-checked="true" tabindex="0" data-view="history"/);
    expect(html).toMatch(/aria-checked="false" tabindex="-1" data-view="map"/);
    expect(html).toMatch(/aria-checked="false" tabindex="-1" data-view="timing"/);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });

  it("is absent when the run has no thread to read", () => {
    expect(head(undefined)).not.toContain("map-history-tab");
  });

  it("offers Map and History alone when the server serves no trace", () => {
    const html = renderToStaticMarkup(<MapHead back={undefined} where="Step 2 of 4" preview={false} timing={undefined}
      history={{ shown: false, toggle: () => undefined }} mode={undefined} closeSheet={undefined} side={null} />);
    expect(html.match(/role="radio"/g)).toHaveLength(2);
    expect(html).not.toContain('data-testid="map-timing-toggle"');
  });

  it("is a 44 px target", () => {
    expect(css("../calls/calls.css")).toMatch(/\.map-timing-toggle \.map-view[^{]*\{[^}]*min-height:\s*44px/);
  });
});

describe("History in the header's group below 1280 px", () => {
  const bar = (segmented: boolean, mapOpen = false, shown = false) => renderToStaticMarkup(
    <ViewToggle mapOpen={mapOpen} setMapOpen={vi.fn()} segmented={segmented} mapButton={{ current: null }} history={{ shown, toggle: vi.fn() }} />);

  it("is a third choice beside Story and Map on a phone, one control with one Tab stop", () => {
    const html = bar(false);
    expect(html.match(/role="radiogroup"/g)).toHaveLength(1);
    expect(html).toMatch(/data-testid="history-open"[^>]*>History</);
    expect(html).toContain('data-testid="map-open"');
    expect(html).not.toContain("<button");
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });

  it("is also there while the map is shown, so the way to the history stays in the bar", () => {
    expect(bar(false, true)).toContain('data-testid="history-open"');
    expect(bar(false, true)).toMatch(/aria-checked="true" tabindex="0" data-testid="map-open"/);
  });

  it("is offered with the story and map choice on a tablet too, checked while its drawer is open", () => {
    expect(bar(true)).toContain('data-testid="history-open"');
    expect(bar(true, false, true)).toMatch(/aria-checked="true" tabindex="0" data-testid="history-open"/);
  });

  it("is a 44 px target on a phone", () => {
    expect(css("../theme/studio.css")).toMatch(/\.view-toggle-item, \.view-toggle-one \{ min-height: 44px;/);
  });

  it("is absent without a thread", () => {
    expect(renderToStaticMarkup(<ViewToggle mapOpen={false} setMapOpen={vi.fn()} segmented={false} mapButton={{ current: null }} />)).not.toContain("history-open");
  });
});
