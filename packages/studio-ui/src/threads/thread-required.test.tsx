// The forms of the conversations list mark the fields they need: the rename field says "required" where a person reads it and
// carries aria-required; the saved chat's file field is named and says how the file is made. Real components in the Node-only
// host, local dependencies mocked. Unit evidence only.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioThread } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ImportThreadAction } from "./ImportThread.js";
import { railThread } from "./shown-thread.js";
import { ThreadRow, type ThreadRowProps } from "./ThreadRow.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "required", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const thread: StudioThread = {
  id: "thread_1", entryId: "support", name: "Plan for Globex", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
};
let context: ReturnType<typeof useConnection>;
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const rowProps = (): ThreadRowProps => ({
  shown: railThread(thread, new Set()), current: false, currentRunId: undefined, showEntry: false,
  openThread: vi.fn(), openRun: vi.fn(), rename: vi.fn(), askDelete: vi.fn(), copy: vi.fn(), saveMetadata: vi.fn()
});

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    location: new URL("http://127.0.0.1:4190/#/e/support"), localStorage: { getItem: () => "open", setItem: vi.fn() },
    matchMedia: () => ({ matches: true })
  }));
  vi.stubGlobal("document", new EventTarget());
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  Object.defineProperty(connection, "info", { configurable: true, get: () => info });
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("required fields of the conversations list", () => {
  it("the rename field says it is required and carries aria-required", async () => {
    host = new ActionHost(() => <ThreadRow {...rowProps()} />); await host.settle();
    click(host, "thread-menu"); click(host, "thread-rename"); await host.settle();
    const field = controls(host.tree, "thread-rename-field")[0]! as { readonly props: Record<string, unknown> };
    expect(field.props["aria-required"]).toBe(true);
    expect(String(field.props.placeholder)).toContain("(required)");
    expect(String(field.props.title)).toContain("(required)");
  });

  it("the saved chat's file field has a name, and is described by the line that says how the file is made", async () => {
    host = new ActionHost(() => <ImportThreadAction navigate={vi.fn()} />); await host.settle();
    click(host, "thread-import-open"); await host.settle();
    const file = controls(host.tree, "import-thread-file");
    expect(file).toHaveLength(1);
    const how = String((file[0]!.props as Record<string, unknown>)["aria-describedby"]);
    expect(html()).toMatch(/<label[^>]*for="import-thread-file"[^>]*>Saved chat<\/label>/);
    expect(html()).toMatch(new RegExp(`<p[^>]*id="${how}"[^>]*>[^<]*“Save as a file”[^<]*</p>`));
  });
});
