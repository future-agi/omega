// @vitest-environment jsdom
// The caller popover names the role from the server's decision (info.caller.may; the server sends no role), says who can grant
// more, and the chip and popover show the person's initials. Deterministic component interactions; not browser evidence.
import type { StudioCaller, StudioCallerAbility, StudioInfo } from "@omega/studio-protocol/client";
import { STUDIO_CALLER_ABILITIES } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "../app/Header.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";
import { roleWords } from "./CallerPopover.js";
import { initials } from "./caller-initials.js";

const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });
async function show(caller: StudioCaller | null): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "k".repeat(43));
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  return host;
}
const chip = (page: HTMLElement) => page.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!;
const all = [...STUDIO_CALLER_ABILITIES];
const but = (...left: StudioCallerAbility[]) => all.filter((ability) => !left.includes(ability));

describe("the caller's role is named from what the server lets it do", () => {
  it("names Full access, Editor and Viewer, keeps a key's kind, says who grants more, and shows initials", async () => {
    expect(roleWords({ name: "Ada", kind: "user", may: all })).toBe("Full access");
    // Deploy, Stop, an agent's code and a call's try are the operator's alone: refused only those, an app caller is an Editor whose
    // deploy and code are the operator's, never "Full access" beside a refusal.
    expect(roleWords({ name: "Ada", kind: "user", may: but("deployment:deploy", "deployment:stop", "source:read", "calls:try") })).toBe("Editor (deploy and code are operator-only)");
    expect(roleWords({ name: "Ada", kind: "user", may: but("deployment:deploy", "deployment:stop", "source:read", "calls:try", "runs:delete") })).toBe("Editor");
    expect(roleWords({ name: "Ada", kind: "user", may: ["run", "threads:create"] })).toBe("Editor");
    expect(roleWords({ name: "Ada", kind: "user", may: [] })).toBe("Viewer");
    expect(roleWords({ name: "ci", kind: "key", may: ["run"] })).toBe("Editor (API key)");
    expect(roleWords({ name: "Deployment token", kind: "key", may: ["run"] })).toBe("Server token (Editor)");
    expect(roleWords({ name: "Platform service", kind: "service", may: all })).toBe("Full access (platform service)");
    expect(roleWords({ name: "Platform service", kind: "service", may: but("deployment:deploy", "source:read") })).toBe("Editor (deploy and code are operator-only) (platform service)");
    expect(roleWords({ name: "Ada", kind: "user" })).toBe("App user; the server decides each action");
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("  robin  ")).toBe("R");
    expect(initials("maximiliana theodora of great snoring")).toBe("MS");

    const page = await show({ name: "Ada Lovelace", kind: "user", id: "ada", may: ["run", "threads:create"] });
    expect(chip(page).querySelector('[data-testid="caller-initials"]')?.getAttribute("data-initials")).toBe("AL");
    await act(async () => { chip(page).click(); });
    await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
    const popover = page.querySelector('[data-testid="caller-popover"]')!;
    expect(popover.querySelector('[data-testid="caller-facts"] dd')?.textContent).toBe("Editor");
    expect(popover.querySelector('[data-testid="caller-avatar"]')?.getAttribute("data-initials")).toBe("AL");
    expect(popover.querySelector('[data-testid="caller-grant"]')?.textContent).toBe("A project admin can change what your role may do.");
  });
});
