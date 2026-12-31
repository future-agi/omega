import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioMemoryRecord, type StudioRunMemory, type StudioRunMemoryQuery } from "@omega/studio-protocol/client";
import { ActionHost, deferred, type ControlProps } from "../presets/actions.test-helpers.js";
import { MemoryDrawer } from "./MemoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const h = vi.hoisted(() => ({ may: undefined as readonly string[] | undefined }));
const state = vi.hoisted(() => ({
  connection: { call: vi.fn(), get info() { return (h.may === undefined ? {} : { caller: { name: "Ada", kind: "user", may: h.may } }) as never; } },
  epoch: 1,
  gate: { kind: "ready" }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => state, useOptionalConnection: () => state }));

const editable: StudioMemoryRecord = { id: "m-1", scope: "session", content: "Prefers concise updates", tags: ["style"], createdAt: "2026-01-01T00:00:00.000Z", changeable: true };
const readonlyRecord: StudioMemoryRecord = { id: "m-2", scope: "global", content: "Shared policy rule", tags: ["policy"], createdAt: "2026-01-02T00:00:00.000Z", changeable: false, shared: true };

const hosts: ActionHost[] = [];
beforeEach(() => {
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null });
  h.may = undefined;
  state.gate.kind = "ready";
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.unmount();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type Props = ControlProps & { "aria-label"?: string; "data-testid"?: string; value?: string; placeholder?: string; type?: string };
function elements(node: ReactNode): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    found.push(child, ...elements(child.props.children));
  });
  return found;
}
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const byTestId = (host: ActionHost, id: string) => elements(host.tree).filter((item) => item.props["data-testid"] === id);
const fieldByLabel = (host: ActionHost, label: string) => {
  const found = elements(host.tree).find((item) => ["input", "textarea", "select"].includes(String(item.type)) && item.props["aria-label"] === label);
  expect(found, `field ${label}`).toBeDefined();
  return found!;
};
const searchInput = (host: ActionHost) => {
  const found = elements(host.tree).find((item) => item.type === "input" && item.props.type === "search");
  expect(found, "search input").toBeDefined();
  return found!;
};

function setup(overrides: {
  getRunMemory?: (runId: string, query?: StudioRunMemoryQuery) => Promise<StudioRunMemory>;
  updateRunMemory?: (runId: string, recordId: string, patch: { content?: string; tags?: readonly string[] }) => Promise<{ record: StudioMemoryRecord }>;
} = {}) {
  const api = {
    getRunMemory: vi.fn(overrides.getRunMemory ?? (async () => ({ available: true as const, records: [editable, readonlyRecord], writableScopes: ["session" as const] }))),
    updateRunMemory: vi.fn(overrides.updateRunMemory ?? (async (_runId, _id, patch) => ({
      record: { ...editable, id: "m-1-v2", content: patch.content ?? editable.content, tags: patch.tags ?? editable.tags }
    })))
  };
  state.connection.call.mockImplementation((callback: (client: typeof api) => unknown) => callback(api));
  return api;
}

function mountDrawer() {
  const host = new ActionHost(() => <MemoryDrawer runId="run-1" close={() => undefined} entryId="support" run={undefined} threadId={undefined} focus={undefined} />);
  hosts.push(host);
  return host;
}

describe("Memory Drawer inline quick-edit", () => {
  it("edits a changeable card directly on the list and omits Quick edit on non-changeable cards", async () => {
    const updated: StudioMemoryRecord = { ...editable, id: "m-1-v2", content: "Prefers brief bullet points", tags: ["style", "bullets"] };
    let currentRecords: StudioMemoryRecord[] = [editable, readonlyRecord];
    const api = setup({
      getRunMemory: async () => ({ available: true, records: currentRecords, writableScopes: ["session"] }),
      updateRunMemory: async () => { currentRecords = [updated, readonlyRecord]; return { record: updated }; }
    });

    const host = mountDrawer();
    await host.settle();
    const editButtons = byTestId(host, "memory-inline-edit-open");
    expect(editButtons).toHaveLength(1);
    editButtons[0]!.props.onClick!();
    host.render();

    expect(byTestId(host, "memory-inline-edit")).toHaveLength(1);
    fieldByLabel(host, "Edit memory content").props.onChange!({ target: { value: "Prefers brief bullet points", checked: false } });
    fieldByLabel(host, "Edit memory tags").props.onChange!({ target: { value: "style, bullets", checked: false } });
    host.render();

    byTestId(host, "memory-inline-save")[0]!.props.onClick!();
    await host.settle();

    expect(api.updateRunMemory).toHaveBeenCalledExactlyOnceWith("run-1", "m-1", { content: "Prefers brief bullet points", tags: ["style", "bullets"] });
    expect(byTestId(host, "memory-inline-edit")).toHaveLength(0);
    expect(html(host)).toContain("Prefers brief bullet points");
  });

  it("disables Quick edit when the caller lacks memory:write and shows refusal on 403", async () => {
    h.may = [];
    const api = setup();
    const host = mountDrawer();
    await host.settle();
    const editButton = byTestId(host, "memory-inline-edit-open")[0]!;
    expect(editButton.props.disabled).toBe(true);
    editButton.props.onClick!();
    host.render();
    expect(byTestId(host, "memory-inline-edit")).toHaveLength(0);
    expect(api.updateRunMemory).not.toHaveBeenCalled();

    h.may = ["memory:write"];
    api.updateRunMemory.mockRejectedValueOnce(new StudioClientError(403, "forbidden", "Read only"));
    const host2 = mountDrawer();
    await host2.settle();
    byTestId(host2, "memory-inline-edit-open")[0]!.props.onClick!();
    host2.render();
    byTestId(host2, "memory-inline-save")[0]!.props.onClick!();
    await host2.settle();
    expect(html(host2)).toContain("Read only");
    expect(html(host2)).not.toContain("Try again");
  });
});

describe("Memory Drawer semantic search", () => {
  it("queries server semantic search, shows no percentage, and drops stale responses", async () => {
    const first = deferred<StudioRunMemory>();
    const second = deferred<StudioRunMemory>();
    let searchCalls = 0;
    const api = setup({
      getRunMemory: async (_runId, query) => {
        if (query === undefined) return { available: true, records: [editable, readonlyRecord], semanticSearch: true };
        searchCalls += 1;
        return searchCalls === 1 ? first.promise : second.promise;
      }
    });

    const host = mountDrawer();
    await host.settle();
    expect(api.getRunMemory).toHaveBeenCalledTimes(1);

    byTestId(host, "memory-search-mode")[0]!.props.onChange!({ target: { value: "semantic", checked: false } });
    host.render();
    searchInput(host).props.onChange!({ target: { value: "billing", checked: false } });
    host.render();
    expect(byTestId(host, "memory-searching")).toHaveLength(1);
    expect(api.getRunMemory).toHaveBeenLastCalledWith("run-1", { q: "billing", mode: "semantic" });

    searchInput(host).props.onChange!({ target: { value: "refund policy", checked: false } });
    host.render();
    expect(api.getRunMemory).toHaveBeenLastCalledWith("run-1", { q: "refund policy", mode: "semantic" });

    second.resolve({
      available: true,
      searchMode: "semantic",
      records: [{ ...editable, score: 0.91, matchMode: "semantic" }]
    });
    await host.settle();

    first.resolve({
      available: true,
      searchMode: "lexical",
      records: [{ ...readonlyRecord, score: 0.42, matchMode: "lexical" }]
    });
    await host.settle();

    const rendered = html(host);
    expect(rendered).toContain("Semantic search · 1 match");
    expect(rendered).not.toMatch(/\d+\s*%/);
    expect(rendered).not.toContain("Shared policy rule");
  });

  it("offers a search by words, not by meaning, where the store has no embedder", async () => {
    const api = setup({
      getRunMemory: async (_runId, query) => query === undefined ? { available: true, records: [editable, readonlyRecord] }
        : { available: true, searchMode: "lexical", records: [{ ...editable, score: 1, matchMode: "lexical" }] }
    });
    const host = mountDrawer();
    await host.settle();
    const mode = () => renderToStaticMarkup(byTestId(host, "memory-search-mode")[0]!);
    expect(mode()).not.toContain("Semantic");
    byTestId(host, "memory-search-mode")[0]!.props.onChange!({ target: { value: "lexical", checked: false } });
    host.render();
    expect(mode()).toContain("Words");
    expect(searchInput(host).props.placeholder).toBe("Search by words");
    searchInput(host).props.onChange!({ target: { value: "updates", checked: false } });
    host.render();
    expect(api.getRunMemory).toHaveBeenLastCalledWith("run-1", { q: "updates", mode: "lexical" });
    await host.settle();
    expect(html(host)).toContain("Word search · 1 match");
    expect(html(host)).not.toMatch(/meaning|\d+\s*%/i);
  });
});
