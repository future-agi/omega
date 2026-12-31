// An edit in the keyed store reads the item again before it saves: what the program wrote meanwhile is not replaced without a word.
// And a search without a hit says so while the store holds items.
import { readFileSync } from "node:fs";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { KeyedStoreSheet } from "./KeyedStoreSheet.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = {
  info: {} as never,
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
};
const item = {
  namespace: ["learners", "tom"],
  key: "settings",
  value: { level: "A1", days: ["Mon"] },
  expiresAt: null,
  created_at: "2026-11-20T00:00:00.000Z",
  updated_at: "2026-11-20T00:00:00.000Z",
};
const written = {
  ...item,
  value: { level: "A2", by: "the program" },
  updated_at: "2026-11-20T00:05:00.000Z",
};

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree).replace(/&quot;/g, '"');
const at = (id: string) => controls(host!.tree, id);
async function openEdit(value: string) {
  host = new ActionHost(() => <KeyedStoreSheet close={() => undefined} />);
  await host.settle();
  click(host, "keyed-store-edit");
  await host.settle();
  change(host, "keyed-store-value", value);
}
async function save() {
  click(host!, "keyed-store-save");
  await host!.settle();
}

beforeEach(() => {
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    querySelector: () => null,
  });
  vi.spyOn(api, "listStoreNamespaces").mockResolvedValue([
    ["learners", "eva"],
    ["learners", "tom"],
  ] as never);
  vi.spyOn(api, "searchStoreItems").mockResolvedValue({
    mode: "list",
    items: [{ ...item, score: null }],
  } as never);
  vi.spyOn(api, "getStoreItem").mockResolvedValue(item as never);
  vi.spyOn(api, "putStoreItem").mockResolvedValue(item as never);
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("an edit of an item that was written meanwhile", () => {
  it("saves nothing, shows what the item holds now, keeps what was typed, and replaces it only when asked again", async () => {
    vi.mocked(api.getStoreItem).mockResolvedValue(written as never);
    await openEdit('{"level":"C1"}');
    await save();
    expect(api.getStoreItem).toHaveBeenCalledExactlyOnceWith(["learners", "tom"], "settings");
    expect(api.putStoreItem).not.toHaveBeenCalled();
    expect(html()).toContain("This item was changed since you opened it. Nothing was saved.");
    expect(html()).toContain("the program");
    expect(at("keyed-store-value")[0]!.props.value).toBe('{"level":"C1"}');
    expect(at("keyed-store-save")[0]!.props.children).toBe("Replace it anyway");
    await save();
    expect(api.putStoreItem).toHaveBeenCalledExactlyOnceWith({
      namespace: ["learners", "tom"],
      key: "settings",
      value: { level: "C1" },
    });
  });

  it("goes on from the value the item holds now, and a later save checks again", async () => {
    vi.mocked(api.getStoreItem).mockResolvedValue(written as never);
    await openEdit('{"level":"C1"}');
    await save();
    click(host!, "keyed-store-use-current");
    expect(JSON.parse(String(at("keyed-store-value")[0]!.props.value))).toEqual(written.value);
    expect(at("keyed-store-changed")).toHaveLength(0);
    await save();
    expect(api.getStoreItem).toHaveBeenCalledTimes(2);
    expect(api.putStoreItem).toHaveBeenCalledExactlyOnceWith({
      namespace: ["learners", "tom"],
      key: "settings",
      value: written.value,
    });
  });

  it("says when the item was deleted meanwhile", async () => {
    vi.mocked(api.getStoreItem).mockRejectedValue(
      new StudioClientError(404, "not_found", "Not found."),
    );
    await openEdit('{"level":"C1"}');
    await save();
    expect(api.putStoreItem).not.toHaveBeenCalled();
    expect(html()).toContain("This item was deleted since you opened it. Nothing was saved.");
    expect(at("keyed-store-save")[0]!.props.children).toBe("Add it again");
    await save();
    expect(api.putStoreItem).toHaveBeenCalledOnce();
  });

  it("saves nothing when the item cannot be read again", async () => {
    vi.mocked(api.getStoreItem).mockRejectedValue(new Error("offline"));
    await openEdit('{"level":"C1"}');
    await save();
    expect(api.putStoreItem).not.toHaveBeenCalled();
    expect(html()).toContain("Could not save this item. Try again.");
    expect(at("keyed-store-value")[0]!.props.value).toBe('{"level":"C1"}');
  });

  it("saves at once when the item is as it was, whatever the order of its keys", async () => {
    vi.mocked(api.getStoreItem).mockResolvedValue({
      ...item,
      value: { days: ["Mon"], level: "A1" },
    } as never);
    await openEdit('{"level":"C1"}');
    await save();
    expect(api.putStoreItem).toHaveBeenCalledOnce();
    expect(html()).toContain("Saved settings in learners.tom.");
  });
});

describe("a search without a hit", () => {
  it.each([
    ["keyed-store-text", "zebra"],
    ["keyed-store-prefix", "nobody"],
    ["keyed-store-filter", '{"open":"never"}'],
  ])("in %s says that no item matches, and shows all items again", async (field, typed) => {
    host = new ActionHost(() => <KeyedStoreSheet close={() => undefined} />);
    await host.settle();
    vi.mocked(api.searchStoreItems).mockResolvedValue({ mode: "list", items: [] } as never);
    change(host, field, typed);
    click(host, "keyed-store-search");
    await host.settle();
    expect(html()).toContain("No items match this search.");
    expect(html()).not.toContain("No items yet");
    vi.mocked(api.searchStoreItems).mockResolvedValue({
      mode: "list",
      items: [{ ...item, score: null }],
    } as never);
    click(host, "keyed-store-show-all");
    await host.settle();
    expect(api.searchStoreItems).toHaveBeenLastCalledWith({ limit: 20 });
    expect(at(field)[0]!.props.value).toBe("");
    expect(at("keyed-store-edit")).toHaveLength(1);
  });
});

describe("the two links of an item", () => {
  type Props = {
    readonly className?: string;
    readonly children?: ReactNode;
    readonly "data-testid"?: string;
  };
  const all = (node: ReactNode): ReactElement<Props>[] =>
    Children.toArray(node).flatMap((child) =>
      isValidElement<Props>(child) ? [child, ...all(child.props.children)] : [],
    );
  it("stand in a row that keeps a space between them", async () => {
    host = new ActionHost(() => <KeyedStoreSheet close={() => undefined} />);
    await host.settle();
    const row = all(host.tree).find((element) => element.props.className === "memory-card-actions");
    expect(all(row?.props.children).map((element) => element.props["data-testid"])).toEqual([
      "keyed-store-edit",
      "keyed-store-delete",
    ]);
    expect(readFileSync(new URL("./memory.css", import.meta.url), "utf8")).toMatch(
      /\.memory-card-actions \{[^}]*display: flex;[^}]*gap: 12px;/,
    );
  });
});
