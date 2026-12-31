// RED first. The sheet is reached only through the registry, as evaluators-sheet.test.tsx does, so each test fails by name.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol/client";
import { KeyedStoreSheet } from "./KeyedStoreSheet.js";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { runMenuItems } from "../run-options/RunMenu.js";
import { useWorkspaceActions, type WorkspaceActionsInput } from "../app/workspace-actions.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/lazy-sheets.js", async () => ({
  LazyEvaluatorsSheet: (await import("../evaluators/EvaluatorsSheet.js")).EvaluatorsSheet, LazyKeyedStoreSheet: (await import("./KeyedStoreSheet.js")).KeyedStoreSheet
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: (): PresetControls => ({
  catalog: undefined, problem: undefined, chosen: null, ref: undefined, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), write: connection.call
}) }));
vi.mock("../presets/PresetSheet.js", () => ({ PresetSheet: () => null }));
vi.mock("../run-options/RunOptionsSheet.js", () => ({ RunOptionsSheet: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn() }));
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: () => ({ state: "ready", value: { protocol: "studio-datasets/1", location: null, datasets: [] } }) }));
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: () => null }));
vi.mock("../evaluators/EvaluatorsSheet.js", async (original) => ({ ...(await original<typeof import("../evaluators/EvaluatorsSheet.js")>()), EvaluatorsSheet: () => null }));

interface Seen { readonly method: string; readonly url: string; readonly body: unknown }
const NOW = 1_800_000_000_000;
const row = (extra: Record<string, unknown> = {}) => ({ namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" }, expiresAt: null,
  created_at: "2026-11-20T00:00:00.000Z", updated_at: "2026-11-20T00:00:00.000Z", ...extra });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const h = { items: [] as unknown[], namespaces: [["users", "u1"]] as unknown, seen: [] as Seen[], namespacesAnswer: undefined as undefined | (() => Response) };
const fakeFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const call: Seen = { method: init?.method ?? "GET", url: String(url), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
  h.seen.push(call);
  if (call.url.endsWith("/studio/v1/store/namespaces")) return h.namespacesAnswer?.() ?? json(h.namespaces);
  if (call.url.endsWith("/studio/v1/store/items/search")) return json({ mode: "list", items: h.items.map((item) => ({ ...(item as object), score: null })) });
  if (call.method === "PUT") { const body = call.body as { namespace: string[]; key: string; value: unknown }; return json(row({ namespace: body.namespace, key: body.key, value: body.value })); }
  if (call.method === "DELETE") return json({ deleted: true });
  if (call.method === "GET" && call.url.includes("/studio/v1/store/items?") && h.items.length > 0) return json(h.items[0]);
  return json({ error: { code: "not_found", message: "Not found." } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const count = (method: string, suffix: string) => h.seen.filter((call) => call.method === method && call.url.endsWith(suffix)).length;
const puts = () => h.seen.filter((call) => call.method === "PUT");
const deletes = () => h.seen.filter((call) => call.method === "DELETE");

let host: ActionHost | undefined;
function mount() {
  const registration = STUDIO_DRAWERS.find((item) => item.id === "keyed-store");
  expect(registration, "Keyed store sheet must be registered").toBeDefined();
  const Drawer = KeyedStoreSheet;
  host = new ActionHost(() => <Drawer close={vi.fn()} />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const status = () => renderToStaticMarkup(controls(host!.tree, "keyed-store-status")[0] ?? <p />);
beforeEach(() => {
  h.items = []; h.namespaces = [["users", "u1"]]; h.seen = []; h.namespacesAnswer = undefined;
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null, getElementById: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Keyed store sheet", () => {
  it("adds an item, then edits it keeping its expiry, and never saves a [redacted] placeholder", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const mounted = mount(); await mounted.settle();
    expect(count("POST", "/store/namespaces")).toBe(1);
    expect(count("POST", "/store/items/search")).toBe(1);
    expect(html()).toContain("No items yet. Add one with Add item.");

    h.items = [row({ expiresAt: NOW + 120_000 })];
    click(mounted, "keyed-store-add");
    change(mounted, "keyed-store-namespace", "users.u1");
    change(mounted, "keyed-store-key", "prefs");
    change(mounted, "keyed-store-value", '{"theme":"dark"}');
    click(mounted, "keyed-store-save"); await mounted.settle();
    expect(puts()).toHaveLength(1);
    expect(puts()[0]!.url).toBe("http://studio.test/studio/v1/store/items");
    expect(puts()[0]!.body).toEqual({ namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } });
    expect(status()).toContain("Saved prefs in users.u1.");
    expect(count("POST", "/store/items/search")).toBe(2);
    expect(count("POST", "/store/namespaces")).toBe(2);
    expect(html()).toContain("Expires ");

    click(mounted, "keyed-store-edit"); await mounted.settle();
    click(mounted, "keyed-store-save"); await mounted.settle();
    expect(puts()).toHaveLength(2);
    expect(puts()[1]!.body).toEqual({ namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" }, ttlSeconds: 120 });

    click(mounted, "keyed-store-edit"); await mounted.settle();
    change(mounted, "keyed-store-value", '{"token":"[redacted]"}');
    click(mounted, "keyed-store-save"); await mounted.settle();
    expect(puts()).toHaveLength(2);
    expect(status()).toContain("This value still shows [redacted] where a secret was hidden. Type the real value, or remove that field, then save.");
  });

  it("deletes an item only after Delete is confirmed", async () => {
    h.items = [row()];
    const mounted = mount(); await mounted.settle();
    click(mounted, "keyed-store-delete");
    const group = renderToStaticMarkup(controls(mounted.tree, "keyed-store-confirm")[0] ?? <p />);
    expect(group).toContain("Delete prefs from users.u1?");
    expect(group).toContain("Delete item confirmation");
    expect(deletes()).toHaveLength(0);
    click(mounted, "keyed-store-keep");
    expect(controls(mounted.tree, "keyed-store-confirm")).toHaveLength(0);
    expect(deletes()).toHaveLength(0);

    click(mounted, "keyed-store-delete");
    const searches = count("POST", "/store/items/search");
    click(mounted, "keyed-store-confirm-delete"); await mounted.settle();
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]!.url).toBe("http://studio.test/studio/v1/store/items?namespace=%5B%22users%22%2C%22u1%22%5D&key=prefs");
    expect(status()).toContain("Deleted prefs from users.u1.");
    expect(count("POST", "/store/items/search")).toBe(searches + 1);
  });

  it("is offered from the ⋯ menu and workspace actions; a server without the store gets one line and no write controls", async () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "keyed-store");
    expect(item, "Keyed store menu item must be registered").toBeDefined();
    expect(item!.label).toBe("Keyed store…");
    expect(item!.available(undefined)).toBe(true);
    expect(item!.viewOnly).toBe(true);
    expect(runMenuItems(STUDIO_MENU_ITEMS, true)).toContain(item);
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("keyed-store");

    // The graph screen's ⋯: the workspace actions offer it and select it to open the sheet.
    const input: WorkspaceActionsInput = { entryId: "entry", agent: "Entry", graph: undefined, readOnly: false, canOpenRecord: true,
      openDrawer: vi.fn(), runAgain: vi.fn(), canListConversations: false, newConversation: undefined,
      runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: vi.fn(), stateless: false, setStateless: vi.fn() };
    function Workspace() {
      const workspace = useWorkspaceActions(input);
      return <><nav>{workspace.actions.map((action) => <button type="button" key={action.id} data-testid="workspace-action"
        onClick={() => { void action.select("run"); }}>{action.label}</button>)}</nav>{workspace.sheet}</>;
    }
    const workspace = new ActionHost(() => <Workspace />);
    try {
      const labels = controls(workspace.tree, "workspace-action").map((control) => control.props.children);
      expect(labels).toContain("Keyed store…");
      click(workspace, "workspace-action", labels.indexOf("Keyed store…")); await workspace.settle();
      expect(renderToStaticMarkup(workspace.tree)).toContain("Keyed store");
      expect(count("POST", "/store/namespaces")).toBe(1);
    } finally { workspace.unmount(); }

    h.seen = [];
    h.namespacesAnswer = () => json({ error: { code: "not_found", message: "Not found." } }, 404);
    const mounted = mount(); await mounted.settle();
    const missing = html();
    expect(missing).toContain("This server has no keyed store. Update omega, then restart omega dev.");
    for (const label of ["Add item", "Edit", "Delete", "Search"]) expect(missing).not.toContain(`>${label}</button>`);
    expect(missing).not.toContain("disabled");
    mounted.unmount();

    h.namespacesAnswer = () => json({ error: { code: "not_found", message: "Store access refused." } }, 404);
    const refused = mount(); await refused.settle();
    expect(html()).toContain("This server refused keyed store access for this Studio link.");
    expect(html()).not.toContain("This server has no keyed store.");
    expect(html()).not.toContain("disabled");
    refused.unmount();

    h.namespacesAnswer = undefined; h.items = [row()];
    const ready = mount(); await ready.settle();
    expect(html()).not.toContain("disabled");
  });
});
