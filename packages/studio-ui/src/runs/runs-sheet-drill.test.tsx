import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunListItem, StudioRunListPage, StudioRunListQuery } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { RunsSheet, type RunsDrill } from "./RunsSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));
vi.mock("../receipts/AuditDrawer.js", () => ({ AuditDrawer: ({ close, runId, threadId }: import("../app/registry.js").DrawerProps) =>
  <button type="button" data-testid="record-stub" data-run={runId} data-thread={threadId} onClick={close}>Back to Runs</button> }));

const run = (id: string, entryId: string | null, status: StudioRunListItem["status"]): StudioRunListItem => ({
  id, entryId, status, workflowId: "workflow", traceId: id, threadId: null, lastCheckpointId: null, project: null,
  createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:01.000Z"
});
const listRuns = vi.fn<(query: StudioRunListQuery) => Promise<StudioRunListPage>>();
const connection = { call: <T,>(use: (api: { listRuns: typeof listRuns }) => Promise<T>) => use({ listRuns }) };
const WINDOW = { since: "2026-11-01T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" };
const mount = async (group?: Omit<Extract<RunsDrill, { by: string }>, "since" | "until">) => {
  const drill: RunsDrill | undefined = group === undefined ? undefined : { ...group, ...WINDOW };
  const host = new ActionHost(() => <RunsSheet close={vi.fn()} readOnly {...(drill === undefined ? {} : { drill })} />);
  await host.settle();
  return host;
};
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const ids = (host: ActionHost) => controls(host.tree, "runs-row").map(({ props }) => (props as { "data-run-id"?: string })["data-run-id"]);

beforeEach(() => listRuns.mockReset());

it("uses a short empty message in the unfiltered list", async () => {
  listRuns.mockResolvedValue({ runs: [], total: 0, nextOffset: null });
  const host = await mount();
  expect(html(host)).toContain("No runs yet.");
  host.unmount();
});

describe("Runs opened from Monitor", () => {
  it("requests the entry and creation window on every page and shows the server's count", async () => {
    listRuns.mockResolvedValueOnce({ runs: [run("older-failure", "review", "failed")], total: 51, nextOffset: 50 })
      .mockResolvedValueOnce({ runs: [run("older-interruption", "review", "interrupted")], total: 51, nextOffset: null });
    const host = await mount({ by: "entry", key: "review", errorsOnly: true, zone: "UTC" });
    const query = { ...WINDOW, entry: "review", status: "failed,interrupted", limit: 50 };
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, offset: 0 });
    expect(html(host)).toContain("Failed or interrupted runs");
    expect(html(host)).toContain("Nov 1, 00:00 – Dec 1, 00:00 UTC");
    expect(html(host)).toContain('Started <time dateTime="2026-11-19T10:00:00.000Z" title="2026-11-19T10:00:00.000Z">Nov 19, 10:00</time>');
    expect(html(host)).toContain("Entry: review");
    expect(html(host)).toContain("Showing 1 of 51");
    expect(ids(host)).toEqual(["older-failure"]);
    click(host, "runs-more");
    await host.settle();
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, offset: 50 });
    expect(ids(host)).toEqual(["older-failure", "older-interruption"]);
    expect(html(host)).toContain("Showing 2 of 51");
    expect(controls(host.tree, "runs-more")).toHaveLength(0);
    host.unmount();
  });

  it("passes the no-entry group as a filter", async () => {
    listRuns.mockResolvedValue({ runs: [], total: 0, nextOffset: null });
    const host = await mount({ by: "entry", key: "(none)", errorsOnly: false });
    expect(listRuns).toHaveBeenLastCalledWith({ ...WINDOW, entry: "(none)", limit: 50, offset: 0 });
    expect(html(host)).toContain("Entry: No entry");
    expect(html(host)).toContain("No matching runs.");
    host.unmount();
  });

  it("passes a status group to the server without changing the group to a broader error filter", async () => {
    listRuns.mockResolvedValue({ runs: [run("selected", "review", "interrupted")], total: 1, nextOffset: null });
    const host = await mount({ by: "status", key: "interrupted", errorsOnly: true });
    expect(listRuns).toHaveBeenLastCalledWith({ ...WINDOW, status: "interrupted", limit: 50, offset: 0 });
    expect(html(host)).toContain("Interrupted runs created Nov 1, 00:00 – Dec 1, 00:00 UTC");
    expect(html(host)).toContain('value="interrupted" selected="">Interrupted</option>');
    expect(ids(host)).toEqual(["selected"]);
    change(host, "runs-status", "succeeded");
    await host.settle();
    expect(listRuns).toHaveBeenLastCalledWith({ ...WINDOW, status: "succeeded", limit: 50, offset: 0 });
    expect(html(host)).toContain("Succeeded runs created Nov 1, 00:00 – Dec 1, 00:00 UTC");
    expect(html(host)).not.toContain("Status: Interrupted");
    host.unmount();
  });

  it.each(["entry", "model"] as const)("changes status without leaving the %s or time scope", async (by) => {
    listRuns.mockResolvedValueOnce({ runs: [run("failed-run", "review", "failed")], total: 1, nextOffset: null })
      .mockResolvedValueOnce({ runs: [run("succeeded-run", "review", "succeeded")], total: 51, nextOffset: 50 })
      .mockResolvedValue({ runs: [], total: 51, nextOffset: null });
    const host = await mount({ by, key: "review", errorsOnly: true });
    const query = { ...WINDOW, [by]: "review", limit: 50 };
    expect(html(host)).toContain('value="failed,interrupted" selected="">Failed or interrupted</option>');
    change(host, "runs-status", "succeeded");
    await host.settle();
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, status: "succeeded", offset: 0 });
    expect(ids(host)).toEqual(["succeeded-run"]);
    expect(html(host)).toContain(`Succeeded runs created Nov 1, 00:00 – Dec 1, 00:00 UTC, newest first.${by === "entry" ? " Entry" : " Model"}: review.`);
    click(host, "runs-more");
    await host.settle();
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, status: "succeeded", offset: 50 });
    change(host, "runs-status", "");
    await host.settle();
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, offset: 0 });
    expect(html(host)).toContain("Runs created Nov 1, 00:00 – Dec 1, 00:00 UTC");
    expect(html(host)).not.toContain("Succeeded runs created");
    host.unmount();
  });

  it("filters every page to the model and still applies the errors filter", async () => {
    listRuns.mockResolvedValueOnce({ runs: [run("selected", "review", "failed")], total: 51, nextOffset: 50 })
      .mockResolvedValueOnce({ runs: [run("older", "review", "interrupted")], total: 51, nextOffset: null });
    const host = await mount({ by: "model", key: "vendor:model", errorsOnly: true });
    const query = { ...WINDOW, model: "vendor:model", status: "failed,interrupted", limit: 50 };
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, offset: 0 });
    expect(html(host)).toContain("Failed or interrupted runs created Nov 1, 00:00 – Dec 1, 00:00 UTC");
    expect(html(host)).toContain("Model: vendor:model");
    expect(html(host)).not.toContain("cannot narrow");
    click(host, "runs-more");
    await host.settle();
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, offset: 50 });
    expect(ids(host)).toEqual(["selected", "older"]);
    host.unmount();
  });

  it("reads the first page again when only the model group changes", async () => {
    listRuns.mockResolvedValue({ runs: [], total: 0, nextOffset: null });
    let key = "vendor:model";
    const host = new ActionHost(() => <RunsSheet close={vi.fn()} readOnly drill={{ ...WINDOW, by: "model", key, errorsOnly: false }} />);
    await host.settle();
    key = "(none)";
    host.render();
    await host.settle();
    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(listRuns).toHaveBeenLastCalledWith({ ...WINDOW, model: "(none)", limit: 50, offset: 0 });
    expect(html(host)).toContain("Model: No model recorded");
    host.unmount();
  });

  it("sets wide drill rows on one line while keeping phone details and the record cue", async () => {
    listRuns.mockResolvedValue({ runs: [run("run-12345678", "review", "failed")], total: 1, nextOffset: null });
    const host = await mount({ by: "entry", key: "review", errorsOnly: false });
    const css = readFileSync(new URL("./runs.css", import.meta.url), "utf8");
    expect(html(host)).toContain('class="sheet preset-sheet runs-sheet runs-drill"');
    expect(css).toMatch(/@media\s*\(min-width:\s*720px\)\s*\{\s*\.runs-drill \.runs-row\s*\{[^}]*flex-direction:\s*row/);
    const row = renderToStaticMarkup(controls(host.tree, "runs-row")[0]!);
    expect(row).toMatch(/review.*Failed · 1\.0 s.*Started .*No chat.*Run 12345678.*Open run record/);
    const project = await mount();
    expect(html(project)).not.toContain("runs-drill");
    host.unmount();
    project.unmount();
  });

  it("opens a run record without a workspace and returns to the same list", async () => {
    listRuns.mockResolvedValue({ runs: [run("selected", "review", "failed")], total: 1, nextOffset: null });
    const host = await mount({ by: "entry", key: "review", errorsOnly: false });
    click(host, "runs-row");
    expect(controls(host.tree, "record-stub")[0]!.props).toMatchObject({ "data-run": "selected" });
    click(host, "record-stub");
    expect(controls(host.tree, "record-stub")).toHaveLength(0);
    expect(ids(host)).toEqual(["selected"]);
    expect(listRuns).toHaveBeenCalledTimes(1);
    host.unmount();
  });
});
