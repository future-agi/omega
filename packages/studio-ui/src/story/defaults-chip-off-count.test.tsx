// @vitest-environment jsdom
// The defaults chip on a turn's meta line says when a default was turned off: "Defaults on · 1 off" when some are on and
// some were turned off, "Defaults off" when none are on, "Defaults on" when nothing was turned off; its title says the same.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { DefaultsChip } from "./DefaultsChip.js";

const ON: StudioAppliedDefaults = { provider: "anthropic", betas: [], contextManagement: [], cacheTtl: "1h", serverTools: ["web_search"], optedOut: [] };
const chip = (applied: StudioAppliedDefaults) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<DefaultsChip applied={applied} />);
  return host.querySelector<HTMLButtonElement>("[data-testid=run-defaults]")!;
};

describe("the defaults chip's off count", () => {
  it("reads Defaults on · 1 off when one default was turned off and others are on", () => {
    const button = chip({ ...ON, optedOut: ["contextManagement"] });
    expect(button.textContent).toBe("Defaults on · 1 off");
    expect(button.title).toBe("The provider defaults this turn's model calls applied; 1 default was turned off");
  });

  it("reads Defaults on · 2 off when two defaults were turned off", () => {
    const button = chip({ ...ON, serverTools: [], optedOut: ["serverTools", "contextManagement"] });
    expect(button.textContent).toBe("Defaults on · 2 off");
    expect(button.title).toBe("The provider defaults this turn's model calls applied; 2 defaults were turned off");
  });

  it("keeps Defaults on when nothing was turned off, and Defaults off when none are on", () => {
    expect(chip(ON).textContent).toBe("Defaults on");
    expect(chip(ON).title).toBe("The provider defaults this turn's model calls applied");
    const none = chip({ provider: "anthropic", betas: [], contextManagement: [], serverTools: [], optedOut: ["serverTools", "promptCacheTtl"] });
    expect(none.textContent).toBe("Defaults off");
  });
});
