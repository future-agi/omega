// @vitest-environment jsdom
// The answer's meta line in Chat: a "Defaults on" chip when the turn's model calls applied provider defaults, opening the
// Provider defaults row (the one the step's call card shows) in one click; and the graph bar's Tools chip, which lists the
// server tools those calls carried beside the agent's own tools, each marked "server".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioAppliedDefaults, StudioNodeCall } from "@omega/studio-protocol/client";
import { AgentToolsLine } from "../chat/ChatScreen.js";
import { DefaultsChip } from "./DefaultsChip.js";
import { runDefaults } from "./run-defaults.js";
import { RunLineView } from "./RunLineView.js";

const APPLIED: StudioAppliedDefaults = { provider: "anthropic", betas: [], contextManagement: ["clear_tool_uses_20250919"], cacheTtl: "1h",
  serverTools: ["web_search"], optedOut: [] };
const model = (callId: string, applied?: StudioAppliedDefaults): StudioNodeCall => ({ kind: "model", seq: 0, at: "2026-01-01T00:00:00.000Z", call: {
  callId, model: "anthropic:claude-sonnet-4-6", turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null, toolCalls: [], content: null,
  ...(applied === undefined ? {} : { appliedDefaults: applied }) } } as StudioNodeCall);

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

describe("the provider defaults on a turn's meta line", () => {
  it("reads the defaults of a turn's model calls, with every server tool the calls carried", () => {
    const calls = new Map([["agent", [model("m1", APPLIED), model("m2", { ...APPLIED, serverTools: ["web_search", "web_fetch"] })]]]);
    expect(runDefaults(calls)).toEqual({ nodeId: "agent", applied: { ...APPLIED, serverTools: ["web_search", "web_fetch"] } });
    expect(runDefaults(new Map([["agent", [model("m1")]]]))).toBeUndefined();
  });

  it("the chip sits on the meta line and opens the Provider defaults row in one click", () => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<RunLineView line={{ status: "succeeded", word: "Done", parts: ["1.2 s"], costHint: undefined }} selected
      defaults={<DefaultsChip applied={APPLIED} />} />));
    const chip = host.querySelector<HTMLButtonElement>(".run-line [data-testid=run-defaults]")!;
    expect(chip.textContent).toBe("Defaults on");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[data-testid=run-defaults-row]")).toBeNull();
    act(() => chip.click());
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    const row = host.querySelector("[data-testid=run-defaults-row]")!;
    expect(row.querySelector("details.provider-defaults")!.hasAttribute("open")).toBe(true);
    expect(row.textContent).toContain("Context management on · cache 1 h · server tools: web search");
  });

  it("the Tools chip lists the server tools beside the agent's own, marked server", () => {
    const html = renderToStaticMarkup(<AgentToolsLine tools={[{ name: "get_weather", description: "Weather" }]} serverTools={["web_search", "web_fetch"]} />);
    expect(html).toContain('data-testid="agent-tool"');
    expect(html.match(/data-testid="agent-server-tool"/g)).toHaveLength(2);
    expect(html).toContain("web_search<span class=\"quiet\"> server</span>");
  });
});
