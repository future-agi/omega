// The keyed store for a caller whose list (info.caller.may) leaves out "store:write": Add item, Edit and Delete are off up front with
// their one reason in the refused-note look, and a click sends nothing; for an editor they are live. A 403 still met on Save or Delete
// is said as the role's refusal in the same look, never "Store access refused." or "Try again.". Deterministic; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioCallerAbility } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { KeyedStoreSheet } from "./KeyedStoreSheet.js";

const h = vi.hoisted(() => ({ may: undefined as readonly string[] | undefined }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info() { return (h.may === undefined ? {} : { caller: { name: "Vera Viewer", kind: "user", may: h.may } }) as never; }
};
const item = { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" }, expiresAt: null, created_at: "2026-11-20T00:00:00.000Z", updated_at: "2026-11-20T00:00:00.000Z" };
const REFUSED = "Your role can't change the keyed store";
let host: ActionHost | undefined;
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
const html = () => decode(renderToStaticMarkup(host!.tree));
async function open(may: readonly StudioCallerAbility[] | undefined) {
  h.may = may;
  host = new ActionHost(() => <KeyedStoreSheet close={() => undefined} />);
  await host.settle();
  return host;
}
beforeEach(() => {
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null });
  vi.spyOn(api, "listStoreNamespaces").mockResolvedValue([["users", "u1"]] as never);
  vi.spyOn(api, "searchStoreItems").mockResolvedValue({ mode: "list", items: [{ ...item, score: null }] } as never);
  vi.spyOn(api, "putStoreItem").mockRejectedValue(new StudioClientError(403, "forbidden", "Store access refused."));
  vi.spyOn(api, "deleteStoreItem").mockRejectedValue(new StudioClientError(403, "forbidden", "Store access refused."));
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the keyed store follows the caller's list", () => {
  it("a viewer finds Add item, Edit and Delete off with the reason in the refused-note look, and a click sends nothing", async () => {
    const mounted = await open([]);
    for (const id of ["keyed-store-add", "keyed-store-edit", "keyed-store-delete"]) {
      const control = controls(mounted.tree, id)[0];
      expect(control, id).toBeDefined();
      expect(control!.props.disabled, id).toBe(true);
    }
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't change the keyed store</);
    expect(controls(mounted.tree, "keyed-store-form")).toHaveLength(0);
    expect(api.putStoreItem).not.toHaveBeenCalled();
    expect(api.deleteStoreItem).not.toHaveBeenCalled();
  });
  it("a viewer's empty store says what a viewer can do, not Add one with Add item", async () => {
    vi.mocked(api.searchStoreItems).mockResolvedValue({ mode: "list", items: [] } as never);
    await open([]);
    expect(html()).not.toContain("Add one with Add item");
    expect(html()).toContain("No items yet. Your role can read the keyed store here, not add to it.");
  });
  it("an editor's Add item, Edit and Delete are live, with no reason", async () => {
    const mounted = await open(["store:write"]);
    for (const id of ["keyed-store-add", "keyed-store-edit", "keyed-store-delete"]) expect(controls(mounted.tree, id)[0]!.props.disabled, id).not.toBe(true);
    expect(html()).not.toContain(REFUSED);
  });
  it("a 403 still met on Save is the role's refusal in the refused-note look, never Store access refused", async () => {
    const mounted = await open(["store:write"]);
    click(mounted, "keyed-store-add");
    change(mounted, "keyed-store-namespace", "users.u2");
    change(mounted, "keyed-store-key", "k");
    click(mounted, "keyed-store-save"); await mounted.settle();
    expect(api.putStoreItem).toHaveBeenCalledOnce();
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't change the keyed store. Store access refused.</);
    expect(html()).not.toMatch(/>Store access refused.</);
  });
  it("a 403 still met on Delete is the role's refusal, never Could not delete this item. Try again.", async () => {
    const mounted = await open(["store:write"]);
    click(mounted, "keyed-store-delete");
    click(mounted, "keyed-store-confirm-delete"); await mounted.settle();
    expect(html()).not.toContain("Try again");
    expect(html()).toMatch(/class="[^"]*refused-note[^"]*"[^>]*>Your role can't change the keyed store/);
  });
});
