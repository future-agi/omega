// "Keep as a test" on a step is an action, so it reads as a secondary button, not a body-text link.
// Deterministic component render; not browser evidence.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { AddToDataset } from "./AddToDataset.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => {
  const client = { datasets: async () => ({ protocol: "studio-datasets/1", location: null, datasets: [] }),
    previewDatasetRow: async () => ({ input: { question: "hi" }, output: null }) };
  const value = {
    connection: { call: (work: (api: unknown) => unknown) => work(client), get info() { return { caller: { name: "Eda Editor", kind: "user", may: ["datasets:update"] } }; } },
    epoch: 1, gate: { kind: "ready" }
  };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("./datasets.css", () => ({}));

const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); });

describe("Keep as a test", () => {
  it("is a secondary button with the same name that opens the form", async () => {
    const host = new ActionHost(() => <AddToDataset entryId="router" runId="run_1" nodeId="route" superstep={2} />);
    hosts.push(host);
    await host.settle();
    const [button] = controls(host.tree, "dataset-add-open");
    expect(button).toBeDefined();
    expect(button!.props.className).toBe("button");
    expect(button!.props["data-variant"]).toBe("secondary");
    expect(String(button!.props.children).trim()).toBe("Keep as a test");
    click(host, "dataset-add-open");
    await host.settle();
    expect(controls(host.tree, "dataset-add-form")).toHaveLength(1);
  });
});
