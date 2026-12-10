// Memory for a caller whose list (info.caller.may) leaves out "memory:write": Add memory, Edit and Delete are off up front with their
// one reason in the refused-note look, and a click sends nothing; for an editor they are live. A 403 still met on Save is said as the
// role's refusal in the same look, never "Could not save this memory. Try again.". Deterministic; not browser evidence.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallerAbility, type StudioMemoryRecord, type StudioRunMemory } from "@omega/studio-protocol/client";
import { ActionHost, type ControlProps } from "../presets/actions.test-helpers.js";
import { MemoryDrawer } from "./MemoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const h = vi.hoisted(() => ({ may: undefined as readonly string[] | undefined }));
const state = vi.hoisted(() => ({ connection: { call: vi.fn(), get info() { return (h.may === undefined ? {} : { caller: { name: "Vera Viewer", kind: "user", may: h.may } }) as never; } }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => state, useOptionalConnection: () => state }));
const record: StudioMemoryRecord = { id: "memory-1", scope: "session", content: "Prefers concise answers", tags: ["preference"], createdAt: "2026-01-01T00:00:00.000Z" };
const REFUSED = "Your role can't add or change memories";
let host: ActionHost | undefined;
type Props = ControlProps & { "aria-label"?: string };
function elements(node: ReactNode): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => { if (!isValidElement<Props>(child)) return; found.push(child, ...elements(child.props.children)); });
  return found;
}
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
const html = () => decode(renderToStaticMarkup(<>{host!.tree}</>));
const button = (label: string) => elements(host!.tree).find((item) => item.type === "button" && item.props.children === label);
const press = (label: string) => { const found = button(label); expect(found, label).toBeDefined(); found!.props.onClick!(); host!.render(); };
const api = {
  getRunMemory: vi.fn<() => Promise<StudioRunMemory>>(),
  createRunMemory: vi.fn(),
  updateRunMemory: vi.fn(),
  deleteRunMemory: vi.fn()
};
async function open(may: readonly StudioCallerAbility[] | undefined) {
  h.may = may;
  host = new ActionHost(() => <MemoryDrawer runId="run-one" close={() => undefined} entryId="entry" run={undefined} threadId={undefined} focus={undefined} />);
  await host.settle();
  return host;
}
beforeEach(() => {
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null });
  api.getRunMemory.mockResolvedValue({ available: true, records: [record], writableScopes: ["session"] });
  api.createRunMemory.mockRejectedValue(new StudioClientError(403, "forbidden", "Memory is read-only for you"));
  api.updateRunMemory.mockRejectedValue(new StudioClientError(403, "forbidden", "Memory is read-only for you"));
  api.deleteRunMemory.mockRejectedValue(new StudioClientError(403, "forbidden", "Memory is read-only for you"));
  state.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Memory follows the caller's list", () => {
  it("a viewer finds Add memory, Edit and Delete off with the reason in the refused-note look, and a click sends nothing", async () => {
    await open([]);
    expect(button("Add memory")?.props.disabled).toBe(true);
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't add or change memories</);
    press("View details");
    expect(button("Edit")?.props.disabled).toBe(true);
    expect(button("Delete")?.props.disabled).toBe(true);
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't add or change memories</);
    expect(api.createRunMemory).not.toHaveBeenCalled();
    expect(api.updateRunMemory).not.toHaveBeenCalled();
    expect(api.deleteRunMemory).not.toHaveBeenCalled();
  });
  it("an editor's Add memory, Edit and Delete are live, with no reason", async () => {
    await open(["memory:write"]);
    expect(button("Add memory")?.props.disabled).not.toBe(true);
    press("View details");
    expect(button("Edit")?.props.disabled).not.toBe(true);
    expect(button("Delete")?.props.disabled).not.toBe(true);
    expect(html()).not.toContain(REFUSED);
  });
  it("a 403 still met on Save of an edit is the role's refusal in the refused-note look, never Try again", async () => {
    await open(["memory:write"]);
    press("View details"); press("Edit"); press("Save"); await host!.settle();
    expect(html()).not.toContain("Try again");
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't add or change memories. Memory is read-only for you.</);
  });
  it("a 403 reading memories is the server's refusal in the refused-note look, never Reopen Memory to try again", async () => {
    api.getRunMemory.mockRejectedValue(new StudioClientError(403, "forbidden", "Memories are hidden from you"));
    await open([]);
    expect(html()).not.toContain("try again");
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>The server refused this: Memories are hidden from you.</);
  });
  it("a 403 still met on Delete is the role's refusal, never Try again", async () => {
    await open(["memory:write"]);
    press("View details"); press("Delete"); press("Delete"); await host!.settle();
    expect(html()).not.toContain("Try again");
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't add or change memories/);
  });
});
