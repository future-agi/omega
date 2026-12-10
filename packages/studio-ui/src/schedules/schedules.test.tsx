// Unit interactions through App and the real authenticated connection; not browser or live-server evidence.
import { Children, isValidElement, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from "react";
import type { StudioCronList, StudioCronView, StudioInfo } from "@omega/studio-protocol";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { App } from "../app/App.js";
import { useEntryKeys } from "../app/useEntryKeys.js";
import { useModalFocus } from "../app/useModalFocus.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({ connection, gate: connection.gate, epoch: connection.epoch + epoch });
  return { useConnection: value, useOptionalConnection: value };
});
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
vi.mock("../add-model/useModelGate.js", async () => ({
  ModelGateContext: (await import("react")).createContext(null),
  useModelGate: () => ({ gate: { beforeSend: vi.fn() }, sheet: null })
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [], project: { threads: {} } }) }));
vi.mock("../changes/ChangesStatus.js", () => ({ ChangesStatus: () => null }));
vi.mock("../drift/DevStatus.js", () => ({ DevStatus: () => null }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../home/HomeScreen.js", () => ({ HomeScreen: () => null }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, vi.fn()] }));
vi.mock("../router/useScreen.js", () => ({ useScreen: () => ({ kind: "home" }) }));
vi.mock("../theme/theme.js", () => ({ useTheme: () => ({ choice: "system", resolved: "light", cycle: vi.fn() }) }));
vi.mock("../app/EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("../app/Header.js", () => ({ Header: ({ status }: { status: ReactNode }) => <header>{status}</header> }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "served-project", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: 262144 }
};
// Same safe view shape as serve/crons.test.ts: neither input nor token belongs in a list response.
const cron: StudioCronView = {
  id: "cron-visible", schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "greet", threadId: null,
  paused: false, nextRunAt: "2026-11-12T10:05:00.000Z", lastRunAt: "2026-11-12T10:00:00.000Z",
  lastRunId: "run-visible", lastSkippedAt: "2026-11-12T09:55:00.000Z", createdAt: "2026-11-12T09:00:00.000Z",
  createdBy: "sha256:0123456789ab"
};
const listed: StudioCronList = { crons: [cron], limit: 50 };
const empty: StudioCronList = { crons: [], limit: 50 };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const http = vi.fn<typeof fetch>();
const read = vi.fn((): Promise<Response> => Promise.resolve(response(listed)));
let connection: StudioConnection;
let epoch = 0;
let host: ActionHost | undefined;
type Props = {
  children?: ReactNode; onClick?: () => void; role?: string; style?: CSSProperties;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  name?: string; value?: string; checked?: boolean;
  onChange?: (event: { currentTarget: { value?: string; checked?: boolean } }) => void;
};
function elements(node: ReactNode, match: (element: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (match(child)) found.push(child);
    found.push(...elements(child.props.children, match));
  });
  return found;
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
async function click(label: string) {
  const buttons = elements(host!.tree, (element) => element.type === "button" && text(element) === label);
  expect(buttons, `one button named ${label}`).toHaveLength(1);
  buttons[0]!.props.onClick!(); host!.render(); await host!.settle();
}
/** The sheet's close (app/chunk-frame.tsx SheetClose): a cross icon button, named by its aria-label. */
const closeControl = (element: ReactElement<Props>) => element.type === "button" && (element.props as { "aria-label"?: string })["aria-label"] === "Close";
async function clickClose() {
  const buttons = elements(host!.tree, closeControl);
  expect(buttons, "one Close control").toHaveLength(1);
  buttons[0]!.props.onClick!(); host!.render(); await host!.settle();
}
async function mount() {
  expect((await connection.probe()).kind).toBe("ready");
  host = new ActionHost(() => <App />); await host.settle();
}
// Schedules requests only: the info read and the page-wide deployment stop read (deployment/DeploymentStopNotice.tsx) are not.
const requests = () => http.mock.calls.filter(([input]) => !["/studio/v1/info", "/studio/v1/deployment/stop"].includes(new URL(String(input)).pathname));
// ActionHost does not render Suspense. Let the real panel chunk finish loading before the tests open it.
beforeAll(() => vi.dynamicImportSettled());

beforeEach(() => {
  vi.useFakeTimers(); epoch = 0; read.mockReset(); read.mockImplementation(async () => response(listed));
  http.mockReset(); http.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/studio/v1/info") return response(info);
    if (path === "/studio/v1/crons") return read();
    throw new Error("Unexpected fixture request");
  });
  vi.stubGlobal("fetch", http);
  connection = new StudioConnection("http://127.0.0.1:4190", "synthetic-schedules-key");
});
afterEach(() => { host?.unmount(); host = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("served project schedules", () => {
  it("reads once on opening through the authenticated client and never polls", async () => {
    const pending = deferred<Response>(); read.mockReturnValue(pending.promise);
    await mount(); expect(requests()).toHaveLength(0); await click("Schedules");
    expect(elements(host!.tree, (element) => element.props.role === "dialog")).toHaveLength(1);
    expect(text(host!.tree)).toMatch(/loading|reading schedules/i);
    expect(text(host!.tree)).not.toContain("No schedules");
    expect(requests().map(([input, init]) => [init?.method, new URL(String(input)).pathname])).toEqual([["GET", "/studio/v1/crons"]]);
    expect(new Headers(requests()[0]![1]?.headers).get("authorization")).toBe("Bearer synthetic-schedules-key");
    pending.resolve(response(listed)); await host!.settle();
    await vi.advanceTimersByTimeAsync(60_000); await host!.settle();
    expect(requests()).toHaveLength(1);
    const buttons = elements(host!.tree, (element) => element.type === "button").map(text);
    for (const label of ["New schedule", "Refresh", "Pause", "Run now", "Edit", "Delete"]) expect(buttons).toContain(label);
    expect(text(host!.tree)).not.toContain("synthetic-schedules-key");
  });

  it("renders only returned safe views with timezone, entry, firing and skipped evidence", async () => {
    const paused: StudioCronView = { ...cron, id: "cron-paused", entry: "paused-entry", paused: true, nextRunAt: "paused-next-must-not-show" };
    read.mockImplementation(async () => response({ crons: [cron, paused], limit: 50 } satisfies StudioCronList));
    await mount(); await click("Schedules");
    const shown = text(host!.tree);
    for (const value of [cron.schedule, cron.timezone, cron.entry, "paused-entry"]) expect(shown).toContain(value);
    const moments = elements(host!.tree, (element) => element.type === "time").map((element) => (element.props as { dateTime?: string }).dateTime);
    for (const value of [cron.nextRunAt!, cron.lastRunAt!, cron.lastSkippedAt!]) expect(moments).toContain(value);
    expect(shown).toMatch(/paused/i); expect(shown).toMatch(/next firing/i); expect(shown).toMatch(/last firing/i); expect(shown).toMatch(/skipped/i);
    expect(shown).not.toContain("paused-next-must-not-show");
    expect(shown).not.toMatch(/48.*hidden|hidden.*48/i);
  });

  it.each([
    ["Enter", "ctrlKey", "primary"], ["Enter", "metaKey", "primary"],
    [".", "ctrlKey", "cancel"], [".", "metaKey", "cancel"]] as const)
  ("contains %s with %s instead of invoking the background %s action", async (key, modifier, action) => {
    // Model bubbling from the rendered modal to the real entry hook's window listener.
    const target = Object.assign(new EventTarget(), { closest: () => null });
    vi.stubGlobal("window", target);
    const actions = { primary: vi.fn(), cancel: vi.fn(), step: vi.fn(), node: vi.fn(),
      openNode: vi.fn(), fit: vi.fn(), escape: vi.fn(), help: vi.fn() };
    await connection.probe();
    function Workspace() { useEntryKeys(actions); return <App />; }
    host = new ActionHost(() => <Workspace />); await host.settle();
    const event = () => Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key, [modifier]: true });
    target.dispatchEvent(event()); expect(actions[action]).toHaveBeenCalledTimes(1); actions[action].mockClear();
    await click("Schedules");
    const dialog = elements(host.tree, (element) => element.props.role === "dialog")[0]!;
    const pressed = event();
    dialog.props.onKeyDown?.(pressed as unknown as ReactKeyboardEvent<HTMLDivElement>);
    if (!pressed.cancelBubble) target.dispatchEvent(pressed);
    expect(actions[action]).not.toHaveBeenCalled();
  });

  it("leaves Tab and Escape defaults to the modal focus handler", async () => {
    await mount(); await click("Schedules");
    expect(useModalFocus).toHaveBeenCalled();
    const dialog = elements(host!.tree, (element) => element.props.role === "dialog")[0]!;
    for (const key of ["Tab", "Escape"]) {
      const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key });
      dialog.props.onKeyDown?.(event as unknown as ReactKeyboardEvent<HTMLDivElement>);
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it("bounds a long schedule list to the viewport with scrolling and a reachable Close control", async () => {
    const crons = Array.from({ length: 50 }, (_, index) => ({ ...cron, id: `cron-${index}`, entry: `entry-${index}` }));
    read.mockImplementation(async () => response({ crons, limit: 50 } satisfies StudioCronList));
    await mount(); await click("Schedules");
    const dialog = elements(host!.tree, (element) => element.props.role === "dialog")[0]!;
    expect(elements(dialog, (element) => element.type === "li")).toHaveLength(50);
    expect(dialog.props.style).toMatchObject({ maxHeight: "calc(100dvh - 32px)", overflowY: "auto", boxSizing: "border-box" });
    expect(elements(dialog, closeControl)).toHaveLength(1);
    await clickClose();
    expect(elements(host!.tree, (element) => element.props.role === "dialog")).toHaveLength(0);
  });

  it("shows genuinely empty only after a successful empty list", async () => {
    read.mockImplementation(async () => response(empty));
    await mount(); await click("Schedules");
    expect(text(host!.tree)).toContain("No schedules");
    expect(text(host!.tree)).not.toMatch(/forbidden|unavailable|loading|reading schedules/i);
  });

  it.each([403, 404, 500])("distinguishes refusal %s from an empty list without echoing server details", async (status) => {
    read.mockImplementation(async () => response({ error: { code: "refused", message: "private-server-detail" } }, status));
    await mount(); await click("Schedules");
    expect(text(host!.tree)).toMatch(status === 403 ? /Your role can't read schedules|The server refused this/ : /unavailable/i);
    expect(text(host!.tree)).not.toContain("No schedules"); expect(text(host!.tree)).not.toContain("private-server-detail");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("renders unavailable for an unanswered request", async () => {
    read.mockRejectedValue(new Error("private-network-detail"));
    await mount(); await click("Schedules");
    expect(text(host!.tree)).toMatch(/unavailable/i);
    expect(text(host!.tree)).not.toContain("No schedules"); expect(text(host!.tree)).not.toContain("private-network-detail");
  });

  it("refreshes on close and reopen and ignores a prior panel reply", async () => {
    const old = deferred<Response>(); read.mockReturnValueOnce(old.promise).mockImplementation(async () => response(empty));
    await mount(); await click("Schedules"); await clickClose(); await click("Schedules");
    expect(read).toHaveBeenCalledTimes(2); expect(text(host!.tree)).toContain("No schedules");
    old.resolve(response(listed)); await host!.settle();
    expect(text(host!.tree)).not.toContain(cron.schedule); expect(text(host!.tree)).toContain("No schedules");
  });

  it.each(["connection", "API", "epoch"])("retires displayed results immediately on %s replacement", async (change) => {
    await mount(); await click("Schedules"); expect(text(host!.tree)).toContain(cron.schedule);
    const pending = deferred<Response>(); read.mockReturnValue(pending.promise);
    if (change === "connection") { connection = new StudioConnection("http://127.0.0.1:4191", "synthetic-next-key"); await connection.probe(); }
    if (change === "API") await connection.useKey("synthetic-next-key");
    if (change === "epoch") epoch++;
    host!.render(); await host!.settle();
    expect(text(host!.tree)).not.toContain(cron.schedule); expect(text(host!.tree)).toMatch(/loading|reading schedules/i);
    expect(read).toHaveBeenCalledTimes(2);
    pending.resolve(response(empty)); await host!.settle(); expect(text(host!.tree)).toContain("No schedules");
  });

  it.each(["connection", "API", "epoch"])("ignores a pending reply after %s replacement", async (change) => {
    const old = deferred<Response>(); read.mockReturnValueOnce(old.promise).mockImplementation(async () => response(empty));
    await mount(); await click("Schedules");
    if (change === "connection") { connection = new StudioConnection("http://127.0.0.1:4191", "synthetic-next-key"); await connection.probe(); }
    if (change === "API") await connection.useKey("synthetic-next-key");
    if (change === "epoch") epoch++;
    host!.render(); await host!.settle(); expect(text(host!.tree)).toContain("No schedules");
    old.resolve(response(listed)); await host!.settle();
    expect(text(host!.tree)).not.toContain(cron.schedule); expect(text(host!.tree)).toContain("No schedules");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(["name", "source"] as const)("retires displayed schedules when project %s changes on the same API", async (field) => {
    await mount(); await click("Schedules"); expect(text(host!.tree)).toContain(cron.schedule);
    const api = connection.api, beforeEpoch = connection.epoch;
    const pending = deferred<Response>(); read.mockReturnValue(pending.promise);
    http.mockImplementationOnce(async () => response({ ...info, project: { ...info.project,
      [field]: field === "name" ? "another-project" : "workflow" } } satisfies StudioInfo));
    expect((await connection.probe()).kind).toBe("ready");
    expect(connection.api).toBe(api); expect(connection.epoch).toBe(beforeEpoch);
    host!.render(); await host!.settle();
    expect(text(host!.tree)).not.toContain(cron.schedule); expect(text(host!.tree)).toContain("Reading schedules");
    expect(read).toHaveBeenCalledTimes(2);
    pending.resolve(response(empty)); await host!.settle(); expect(text(host!.tree)).toContain("No schedules");
  });

  it.each(["name", "source"] as const)("rejects a pending schedule reply after project %s changes before rendering", async (field) => {
    const old = deferred<Response>(); read.mockReturnValueOnce(old.promise).mockImplementation(async () => response(empty));
    await mount(); await click("Schedules");
    const api = connection.api, beforeEpoch = connection.epoch;
    http.mockImplementationOnce(async () => response({ ...info, project: { ...info.project,
      [field]: field === "name" ? "another-project" : "workflow" } } satisfies StudioInfo));
    expect((await connection.probe()).kind).toBe("ready");
    expect(connection.api).toBe(api); expect(connection.epoch).toBe(beforeEpoch);
    expect(host!.dirty).toBe(false);
    old.resolve(response(listed));
    // Drain completion without rendering: an obsolete response must not even enqueue state.
    for (let turn = 0; turn < 48; turn++) await Promise.resolve();
    expect(host!.dirty).toBe(false);
    host!.render(); await host!.settle();
    expect(read).toHaveBeenCalledTimes(2); expect(text(host!.tree)).toContain("No schedules");
    expect(text(host!.tree)).not.toContain(cron.schedule);
  });

  it("drops Schedules on a development server and the old server's schedules", async () => {
    await mount(); await click("Schedules"); expect(text(host!.tree)).toContain(cron.schedule);
    http.mockImplementation(async () => response({ ...info, server: { name: "omega dev", version: "test" } } satisfies StudioInfo));
    connection = new StudioConnection("http://127.0.0.1:4191", undefined); await connection.probe();
    host!.render(); await host!.settle();
    expect(text(host!.tree)).not.toContain(cron.schedule);
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Schedules")).toHaveLength(1);
  });
});

describe("schedule changes", () => {
  const view = (body: unknown, status = 200) => response(body, status);
  let current: StudioCronList;
  let answers: Record<string, () => Response>;
  const calls = () => requests().map(([input, init]) => {
    const url = new URL(String(input));
    return { method: init?.method ?? "GET", path: url.pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, headers: new Headers(init?.headers) };
  });
  beforeEach(() => {
    current = listed; answers = {};
    http.mockReset(); http.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname, key = `${init?.method ?? "GET"} ${path}`;
      if (path === "/studio/v1/info") return response(info);
      if (answers[key] !== undefined) return answers[key]!();
      if (key === "GET /studio/v1/crons") return view(current);
      if (key === "POST /studio/v1/crons") return view({ ...cron, id: "cron-new" }, 201);
      if (key === "PATCH /studio/v1/crons/cron-visible") return view(cron);
      if (key === "POST /studio/v1/crons/cron-visible/run") return view({ id: "run-now-1" }, 202);
      if (key === "DELETE /studio/v1/crons/cron-visible") return view({ id: "cron-visible", deleted: true });
      throw new Error("Unexpected fixture request");
    });
  });
  const field = async (name: string, value: string) => {
    const found = elements(host!.tree, (element) => element.props.name === name);
    expect(found, `one field named ${name}`).toHaveLength(1);
    found[0]!.props.onChange!({ currentTarget: { value } }); host!.render(); await host!.settle();
  };
  const gets = () => calls().filter((call) => call.method === "GET" && call.path === "/studio/v1/crons");
  const shown = () => text(host!.tree);

  it("adds a schedule from the New schedule form and reads the list again", async () => {
    await mount(); await click("Schedules"); await click("New schedule");
    await field("schedule", "0 9 * * 1"); await field("timezone", "Europe/Berlin"); await field("input", "{");
    await click("Add schedule");
    expect(calls().filter((call) => call.method === "POST")).toHaveLength(0);
    expect(shown()).toContain("Input must be valid JSON.");
    await field("input", '{"topic":"news"}');
    await click("Add schedule");
    const posts = calls().filter((call) => call.method === "POST" && call.path === "/studio/v1/crons");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ schedule: "0 9 * * 1", timezone: "Europe/Berlin", input: { topic: "news" } });
    expect(posts[0]!.headers.get("idempotency-key")).toBeTruthy();
    expect(posts[0]!.headers.get("authorization")).toBe("Bearer synthetic-schedules-key");
    expect(gets()).toHaveLength(2);
    expect(shown()).toContain("Schedule added.");
  });

  it("pauses, resumes and runs a schedule now through the cron's own routes", async () => {
    answers["PATCH /studio/v1/crons/cron-visible"] = () => {
      const paused = current.crons[0]!.paused;
      current = { crons: [{ ...cron, paused: !paused, nextRunAt: paused ? cron.nextRunAt : null }], limit: 50 };
      return view(current.crons[0]);
    };
    await mount(); await click("Schedules");
    const patches = () => calls().filter((call) => call.method === "PATCH");
    await click("Pause");
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.path).toBe("/studio/v1/crons/cron-visible");
    expect(patches()[0]!.body).toEqual({ paused: true });
    expect(shown()).toContain("Schedule paused.");
    await click("Resume");
    expect(patches()[1]!.body).toEqual({ paused: false });
    expect(shown()).toContain("Schedule resumed.");
    await click("Run now");
    const runs = calls().filter((call) => call.method === "POST" && call.path === "/studio/v1/crons/cron-visible/run");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.body).toEqual({});
    expect(runs[0]!.headers.get("idempotency-key")).toBeTruthy();
    expect(shown()).toContain("Run started.");
    current = { crons: [{ ...cron, newThread: true, onRunCompleted: "delete" }], limit: 50 };
    await click("Refresh");
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Run now")).toHaveLength(0);
  });

  it("deletes a schedule only after the confirm step", async () => {
    await mount(); await click("Schedules");
    await click("Delete");
    expect(calls().filter((call) => call.method === "DELETE")).toHaveLength(0);
    expect(shown()).toContain("Delete this schedule? Runs it already started are kept.");
    await click("Keep schedule");
    expect(calls().filter((call) => call.method === "DELETE")).toHaveLength(0);
    const before = gets().length;
    await click("Delete"); await click("Delete schedule");
    const deletes = calls().filter((call) => call.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.path).toBe("/studio/v1/crons/cron-visible");
    expect(gets()).toHaveLength(before + 1);
    expect(shown()).toContain("Schedule deleted.");
  });

  it("shows the cron sentence for a refused schedule and hides others' details", async () => {
    const sentence = "schedule must be a cron expression of five fields: minute, hour, day of month, month and day of week.";
    answers["POST /studio/v1/crons"] = () => view({ error: { code: "invalid_cron", message: sentence } }, 400);
    await mount(); await click("Schedules"); await click("New schedule");
    await field("schedule", "nonsense"); await click("Add schedule");
    expect(shown()).toContain(sentence);
    expect(elements(host!.tree, (element) => element.props.name === "schedule")).toHaveLength(1);
    answers["PATCH /studio/v1/crons/cron-visible"] = () => view({ error: { code: "x", message: "private-server-detail" } }, 500);
    await click("Cancel");
    await click("Pause");
    expect(shown()).toContain("The change was not saved. Press Refresh and try again.");
    expect(shown()).not.toContain("private-server-detail");
  });
});

describe("omega dev schedules", () => {
  it("has no Schedules under omega dev and reads no schedules", async () => {
    http.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/studio/v1/info") return response({ ...info, server: { name: "omega dev", version: "test" } } satisfies StudioInfo);
      if (path === "/studio/v1/crons") return read();
      throw new Error("Unexpected fixture request");
    });
    await mount();
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Schedules")).toHaveLength(1);
    expect(requests()).toHaveLength(0);
  });
});

describe("schedules under StrictMode", () => {
  // StrictMode runs mount, cleanup, mount. The host has no such mode, so run every effect cleanup and mark the effects stale.
  const strictRemount = () => {
    const fibers = (host as unknown as { fibers: Map<string, { effects: Array<{ deps?: unknown; cleanup?: unknown } | undefined> }> }).fibers;
    for (const fiber of fibers.values()) for (const effect of fiber.effects) {
      if (effect === undefined) continue;
      if (typeof effect.cleanup === "function") effect.cleanup();
      effect.cleanup = undefined; effect.deps = undefined;
    }
    host!.render();
  };
  it("the schedules panel still shows its list after a StrictMode remount", async () => {
    const pending = deferred<Response>(); read.mockReturnValue(pending.promise);
    await mount(); await click("Schedules");
    strictRemount(); await host!.settle();
    pending.resolve(response(listed)); await host!.settle();
    expect(text(host!.tree)).toContain(cron.schedule);
    expect(text(host!.tree)).not.toContain("Reading schedules");
  });
});
