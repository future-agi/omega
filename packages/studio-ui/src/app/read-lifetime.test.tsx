// Focused display-cache tests complement the reference action/completion ownership suite.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import type { Loaded } from "./hooks.js";
import { useReadDisplay } from "./read-lifetime.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: vi.fn() }));

let owner: number;
let read: Loaded<readonly string[]>;
let displayed: readonly string[] | undefined;
let host: ActionHost | undefined;
function Witness() { displayed = useReadDisplay(owner, read); return null; }
function mount() { host = new ActionHost(() => <Witness />); }
function render() { host!.render(); }
beforeEach(() => { owner = 0; read = { state: "loading" }; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("read display lifetime", () => {
  it("retains only a committed ready value through same-owner loading and failure", () => {
    mount();
    expect(displayed).toBeUndefined();
    const rows = ["kept"];
    read = { state: "ready", value: rows }; render();
    expect(displayed).toBe(rows);
    read = { state: "loading" }; render();
    expect(displayed).toBe(rows);
    expect(read.state, "display retention does not make the current read ready").toBe("loading");
    read = { state: "failed", message: "fixture" }; render();
    expect(displayed).toBe(rows);
    expect(read.state).toBe("failed");
  });

  it("clears retained display across an intervening owner commit, including A-B-A", () => {
    read = { state: "ready", value: ["owner A"] }; mount();
    owner = 1; read = { state: "loading" }; render();
    expect(displayed).toBeUndefined();
    owner = 0; render();
    expect(displayed, "returning to A cannot revive rows discarded at the B commit").toBeUndefined();
    read = { state: "ready", value: ["fresh A"] }; render();
    expect(displayed).toEqual(["fresh A"]);
  });

  it("replaces retained rows with a newer ready empty result", () => {
    read = { state: "ready", value: ["old"] }; mount();
    const empty: readonly string[] = [];
    read = { state: "ready", value: empty }; render();
    expect(displayed).toBe(empty);
    read = { state: "loading" }; render();
    expect(displayed).toBe(empty);
  });

  it("accepts fresh ready objects on every render without scheduling render-phase updates", () => {
    let renders = 0;
    function FreshReady() {
      renders += 1;
      displayed = useReadDisplay(0, { state: "ready", value: ["fresh"] });
      return null;
    }
    host = new ActionHost(() => <FreshReady />);
    expect(renders).toBe(1);
    expect(host.dirty).toBe(false);
    host.render();
    expect(renders).toBe(2);
    expect(displayed).toEqual(["fresh"]);
    expect(host.dirty).toBe(false);
  });
});
