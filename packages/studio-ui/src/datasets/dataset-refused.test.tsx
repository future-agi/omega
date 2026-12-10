// The Tests sheet for a caller whose list (info.caller.may) refuses changing tests, deleting a test set or running tests: every control
// that would write (a test's Edit and Remove, Add example, Import rows, Delete this test set, Run tests, and Keep as a test on a step) is
// off up front with its one reason "Your role can't …" on its own line under it (the tests' Edit and Remove share one line, said once
// above the tests, each button keeping the reason as its title); for an editor each is live. A 403 that still comes back
// is said in the same voice, the server's reason after it. Deterministic component interactions; not browser evidence.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallerAbility, type StudioClient, type StudioDataset, type StudioDatasetRow } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { AddToDataset } from "./AddToDataset.js";
import { DatasetView } from "./DatasetView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const state = vi.hoisted(() => ({ may: [] as readonly string[], call: (() => undefined) as (work: (api: unknown) => unknown) => unknown }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = {
    connection: { call: (work: (api: unknown) => unknown) => state.call(work), get info() { return { caller: { name: "Vera Viewer", kind: "user", may: state.may } }; } },
    epoch: 1, gate: { kind: "ready" }
  };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("./datasets.css", () => ({}));

const VIEWERS = "Viewers can look but not change anything. Ask a project editor.";
const row = (id: string): StudioDatasetRow => ({ id, input: { question: id }, output: null, source: { runId: "run_1", nodeId: "route", superstep: 2, entryId: "router" }, createdAt: "2026-11-18T00:00:00.000Z" });
const hosts: ActionHost[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); });
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");

function api(refuse = false) {
  const client = {
    dataset: async (name: string): Promise<StudioDataset> => ({ protocol: "studio-datasets/1", name, location: null, rows: [row("row_1"), row("row_2")] }),
    datasets: async (): ReturnType<StudioClient["datasets"]> => ({ protocol: "studio-datasets/1", location: null, datasets: [] }),
    experiments: async (): ReturnType<StudioClient["experiments"]> => ({ protocol: "studio-experiments/1", experiments: [] }),
    evaluators: { list: async () => ({ evaluators: [], total: 0 }) },
    presets: async (entryId: string): ReturnType<StudioClient["presets"]> => ({ protocol: "studio-presets/1", entryId, presets: [], defaultPresetId: null, options: { agents: [], contextSchema: null, nodes: [], problems: [] } }),
    deleteDatasetRow: async () => { if (refuse) throw new StudioClientError(403, "forbidden", VIEWERS); return { protocol: "studio-datasets/1", dataset: "lanes", row: "row_1", rows: 0 }; }
  };
  state.call = (work) => work(client);
}
async function view(may: readonly StudioCallerAbility[], refuse = false) {
  state.may = may;
  api(refuse);
  const host = new ActionHost(() => <div>
    <DatasetView entryId="router" name="lanes" experimentId={undefined} chooseExperiment={() => undefined} openRun={() => undefined} />
    <AddToDataset entryId="router" runId="run_1" nodeId="route" superstep={2} />
  </div>);
  hosts.push(host);
  await host.settle();
  return host;
}
/** Whether the control is disabled, and the markup right after it (where its reason must be, on its own line). */
function control(host: ActionHost, testId: string): { disabled: boolean; next: string } {
  const page = decode(renderToStaticMarkup(host.tree));
  const at = page.indexOf(`data-testid="${testId}"`);
  expect(at, testId).toBeGreaterThan(-1);
  const open = page.lastIndexOf("<button", at);
  const end = page.indexOf("</button>", at) + "</button>".length;
  return { disabled: /\sdisabled=""/.test(page.slice(open, page.indexOf(">", at))), next: page.slice(end, end + 160) };
}
const REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["dataset-example-save", "Your role can't add or change tests"],
  ["dataset-import-open", "Your role can't add or change tests"],
  ["dataset-add-open", "Your role can't add or change tests"],
  ["experiment-start", "Your role can't run tests"],
  ["dataset-delete", "Your role can't delete test sets"]
];

describe("the Tests sheet follows the caller's list", () => {
  it("a viewer finds every write off, each with its reason on its own line under it", async () => {
    const host = await view([]);
    for (const testId of ["dataset-row-edit", "dataset-row-remove"]) expect(control(host, testId).disabled, testId).toBe(true);
    for (const [testId, reason] of REFUSED) {
      const found = control(host, testId);
      expect(found.disabled, testId).toBe(true);
      expect(found.next, testId).toMatch(new RegExp(`^<span class="[^"]*refused-line[^"]*" data-testid="refused-note">${reason}</span>`));
    }
  });

  it("a viewer reads the tests' reason once, above the tests, not on every row; each row's Edit and Remove are off with it as their title", async () => {
    const host = await view([]);
    const page = decode(renderToStaticMarkup(host.tree));
    const list = page.slice(page.indexOf('data-testid="dataset-rows"'), page.indexOf("</ol>"));
    expect(list, "no reason inside the list of tests").not.toContain("refused-note");
    expect(list, "the reason is not said on a row (only as each button's title)").not.toMatch(/>Your role can't/);
    const above = page.slice(0, page.indexOf('data-testid="dataset-rows"'));
    expect(above).toMatch(/<span id="dataset-rows-refused" class="[^"]*refused-line[^"]*" data-testid="refused-note">Your role can't add or change tests<\/span><ol /);
    for (const testId of ["dataset-row-edit", "dataset-row-remove"]) {
      const buttons = controls(host.tree, testId);
      expect(buttons, testId).toHaveLength(2);
      for (const button of buttons) {
        const props = button.props as Record<string, unknown>;
        expect(props["disabled"], testId).toBe(true);
        expect(props["data-refused"], testId).toBe(true);
        expect(props["title"], testId).toBe("Your role can't add or change tests");
        expect(props["aria-describedby"], testId).toBe("dataset-rows-refused");
      }
    }
  });

  it("an editor finds each of them live, with no reason", async () => {
    const host = await view(["datasets:update", "datasets:delete", "experiments:create"]);
    for (const [testId] of [["dataset-row-edit"], ["dataset-row-remove"], ...REFUSED]) expect(control(host, testId!).disabled, testId).toBe(false);
    expect(decode(renderToStaticMarkup(host.tree))).not.toContain("Your role can't");
  });

  it("a 403 that still comes back on Remove reads in the role's voice, with the server's reason after it", async () => {
    const host = await view(["datasets:update", "datasets:delete", "experiments:create"], true);
    click(host, "dataset-row-remove");
    click(host, "dataset-row-remove-yes");
    await host.settle();
    expect(decode(renderToStaticMarkup(host.tree))).toContain(`Your role can't add or change tests. ${VIEWERS}`);
  });

  it("the refused line sits under the control: greyed, not-allowed, never a live-looking link", () => {
    const css = readFileSync(new URL("./datasets.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.refused-line\s*\{[^}]*display:\s*block/);
    expect(css).toMatch(/\[data-refused\]:disabled\s*\{[^}]*cursor:\s*not-allowed[^}]*text-decoration:\s*none/);
  });
});
