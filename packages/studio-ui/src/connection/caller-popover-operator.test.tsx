// @vitest-environment jsdom
// The caller popover names "Full access" only for a caller the server lets do everything, the operator's abilities included: a caller
// refused only those is an Editor whose deploy and code are the operator's, never "Full access" beside a refusal. The operator's
// abilities are listed under "You can't" in the operator's words, with no line about a project admin when they are all that is refused,
// and "You can't" comes first in "Everything you can and can't do". Deterministic component interactions; not browser evidence.
import { STUDIO_CALLER_ABILITIES, type StudioCaller, type StudioCallerAbility, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "../app/Header.js";
import { roleWords, summaryWords } from "./CallerPopover.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";

const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });
async function popover(caller: StudioCaller): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "k".repeat(43));
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!.click(); });
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
  return host.querySelector<HTMLElement>('[data-testid="caller-popover"]')!;
}
const OPERATOR: readonly StudioCallerAbility[] = ["deployment:deploy", "deployment:stop", "source:read", "calls:try", "team:add"];
const all = [...STUDIO_CALLER_ABILITIES];
const but = (...left: readonly StudioCallerAbility[]) => all.filter((ability) => !left.includes(ability));

describe("the operator's abilities in the caller popover", () => {
  it("names Full access only for a caller who may do everything, and an Editor refused only the operator's abilities", () => {
    expect(roleWords({ name: "Deployment token", kind: "key", may: all })).toBe("Server token (Full access)");
    expect(roleWords({ name: "Ada", kind: "user", may: but(...OPERATOR) })).toBe("Editor (deploy and code are operator-only)");
    expect(roleWords({ name: "Ada", kind: "user", may: but(...OPERATOR, "runs:delete") })).toBe("Editor");
  });
  it("names a caller who may not run a Viewer, with no claim about prices", () => {
    expect(roleWords({ name: "Vera", kind: "user", may: [] })).toBe("Viewer");
    expect(roleWords({ name: "Vera", kind: "user", may: ["source:read", "prices:write"] })).toBe("Viewer");
    expect(roleWords({ name: "Vera", kind: "user", may: ["queues:add", "feedback:create", "shares:create"] })).toBe("Viewer");
  });
  it("says the summary of a caller refused only the operator's abilities in the operator's words", () => {
    expect(summaryWords(but(...OPERATOR), ["Open Deploy and deploy", "Stop the deployment", "Open an agent's code", "Try a call", "Add agents to an entry's team"])).toBe(
      "You can do everything this page offers. Deploying, stopping the deployment, an agent's code, trying a call and adding agents to a team are kept for the server's operator."
    );
  });
  it("lists the operator's abilities under You can't in the operator's words, first, with no line about a project admin", async () => {
    const shown = await popover({ name: "Ada Lovelace", kind: "user", id: "ada", may: but(...OPERATOR) });
    expect(shown.querySelector('[data-testid="caller-grant"]')).toBeNull();
    const refused = shown.querySelector('[data-testid="caller-refused"]')!.textContent!;
    expect(refused).toContain("Only the server operator can deploy");
    expect(refused).toContain("Only the server operator can try a call");
    expect(refused).not.toContain("Your role");
    const heads = [...shown.querySelectorAll(".caller-popover-head")].map((head) => head.textContent);
    expect(heads).toEqual(["You can't", "You can"]);
    expect(shown.textContent).not.toContain("Full access");
  });
  it("keeps the project admin line for a role refused more than the operator's abilities, and lists sharing and rating", async () => {
    const shown = await popover({ name: "Vera Viewer", kind: "user", id: "vera", may: [] });
    expect(shown.querySelector('[data-testid="caller-grant"]')).not.toBeNull();
    const refused = shown.querySelector('[data-testid="caller-refused"]')!.textContent!;
    for (const words of ["Share runs", "Rate runs", "Add, change or delete keyed store items", "Add, edit or delete memories", "Try a call", "Add agents to an entry's team"]) expect(refused).toContain(words);
  });
});
