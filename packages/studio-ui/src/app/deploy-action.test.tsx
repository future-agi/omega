// Existing App entry point and the existing hook lifecycle harness: no new-component import on RED.
// These are unit interaction assertions, not browser, focus, width or Docker acceptance evidence.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { App } from "./App.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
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
vi.mock("./EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("./Header.js", () => ({ Header: ({ status }: { status: ReactNode }) => <header>{status}</header> }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

type Snapshot = { attemptId?: string; attempt: number; version: number; state: string; logs: string[]; url: string | null };
type Props = { children?: ReactNode; onClick?: () => void; href?: string; role?: string; disabled?: boolean; "aria-live"?: string };
const idle: Snapshot = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const running: Snapshot = { attemptId: "row51-attempt-a", attempt: 1, version: 1, state: "running", logs: ["Building image"], url: null };
const done: Snapshot = { ...running, version: 2, state: "succeeded", url: "http://127.0.0.1:4231" };
const send = vi.fn<(method: string, path: string, body?: unknown) => Promise<Snapshot>>();
function freshConnection(clientSend = send) {
  const api = { send: clientSend };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "whole-project", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"] },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof freshConnection>; gate: { kind: string }; epoch: number };
let host: ActionHost | undefined;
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
function button(label: string) {
  const found = elements(host!.tree, (element) => element.type === "button" && text(element) === label);
  expect(found, `one button named ${label}`).toHaveLength(1);
  return found[0]!;
}
async function click(label: string) {
  button(label).props.onClick!();
  host!.render();
  await vi.dynamicImportSettled();
  await host!.settle();
}
/** The sheet's close (app/chunk-frame.tsx SheetClose): a cross icon button, named by its aria-label. */
async function clickClose() {
  const found = elements(host!.tree, (element) => element.type === "button" && (element.props as { "aria-label"?: string })["aria-label"] === "Close");
  expect(found, "one Close control").toHaveLength(1);
  found[0]!.props.onClick!();
  host!.render();
  await host!.settle();
}
async function mount() { host = new ActionHost(() => <App />); await host.settle(); }
const gets = () => send.mock.calls.filter(([method]) => method === "GET");
const posts = () => send.mock.calls.filter(([method]) => method === "POST");

// The panel is a separate chunk its first Deploy press imports; each click waits for that import to settle.
beforeAll(() => vi.dynamicImportSettled());

beforeEach(() => {
  vi.useFakeTimers(); send.mockReset(); send.mockResolvedValue(idle);
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch };
});
afterEach(() => { host?.unmount(); host = undefined; vi.clearAllTimers(); vi.useRealTimers(); });

describe("App project Deploy action", () => {
  it("opens without starting and names the fixed local target and whole project before confirmation", async () => {
    await mount();
    expect(send).not.toHaveBeenCalled();
    await click("Deploy");
    expect(gets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
    expect(text(host!.tree)).toContain("whole-project");
    expect(text(host!.tree)).toMatch(/Docker/i);
    expect(text(host!.tree)).toMatch(/whole project/i);
    expect(elements(host!.tree, (element) => element.props.role === "dialog")).toHaveLength(1);
    expect(button("Deploy whole-project").props.disabled).not.toBe(true);
    expect(elements(host!.tree, (element) => element.type === "input")).toHaveLength(0);
  });

  it("guards duplicate clicks before POST responds and renders bounded progress without live logs", async () => {
    const accepted = deferred<Snapshot>();
    send.mockImplementation((method) => method === "POST" ? accepted.promise : Promise.resolve(idle));
    await mount(); await click("Deploy");
    const start = button("Deploy whole-project").props.onClick!;
    start(); start(); host!.render(); await host!.settle();
    expect(posts()).toEqual([["POST", "/studio/v1/deploy", {}]]);
    accepted.resolve(running); await host!.settle();
    expect(text(host!.tree)).toContain("Building image");
    const logs = elements(host!.tree, (element) => element.type === "pre");
    expect(logs).toHaveLength(1);
    expect(logs[0]!.props["aria-live"]).toBeUndefined();
    expect(logs[0]!.props.role).not.toBe("status");
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Cancel")).toHaveLength(0);
  });

  it("keeps only one poll outstanding and ignores a read that resolves after unmount", async () => {
    const pending = deferred<Snapshot>(); send.mockReturnValue(pending.promise);
    await mount(); await click("Deploy");
    await vi.advanceTimersByTimeAsync(10_000); await host!.settle();
    expect(gets()).toHaveLength(1);
    host!.unmount();
    pending.resolve(done); await host!.settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
  });

  it("closing stops polling but never cancels; reopening reads the server attempt", async () => {
    send.mockResolvedValue(running);
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toMatch(/does not stop|continues/i);
    await clickClose();
    const count = gets().length;
    await vi.advanceTimersByTimeAsync(10_000); await host!.settle();
    expect(gets()).toHaveLength(count);
    send.mockResolvedValue(done); await click("Deploy");
    expect(gets()).toHaveLength(count + 1);
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain(done.url);
    expect(send.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("ignores a prior-panel GET after reopen so an older attempt cannot overwrite a newer result", async () => {
    const old = deferred<Snapshot>(); send.mockReturnValueOnce(old.promise).mockResolvedValue(done);
    await mount(); await click("Deploy"); await clickClose(); await click("Deploy");
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain(done.url);
    old.resolve(idle); await host!.settle();
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain(done.url);
    expect(posts()).toHaveLength(0);
  });

  it("connection/API replacement retires stale replies and uses the new authenticated client", async () => {
    const old = deferred<Snapshot>(); send.mockReturnValueOnce(old.promise).mockResolvedValue(done);
    await mount(); await click("Deploy");
    const replacementSend = vi.fn<typeof send>().mockResolvedValue(done);
    const connection = freshConnection(replacementSend);
    context = { connection, gate: connection.gate, epoch: 2 };
    host!.render(); await host!.settle();
    expect(gets()).toHaveLength(1);
    expect(replacementSend.mock.calls).toEqual([["GET", "/studio/v1/deploy"]]);
    old.resolve({ ...done, url: "http://127.0.0.1:4999" }); await host!.settle();
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href))
      .not.toContain("http://127.0.0.1:4999");
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain(done.url);
    await vi.advanceTimersByTimeAsync(10_000); await host!.settle();
    expect(send.mock.calls).toEqual([["GET", "/studio/v1/deploy"]]);
    expect(replacementSend.mock.calls.every(([method, path]) => method === "GET" && path === "/studio/v1/deploy")).toBe(true);
    expect(posts()).toHaveLength(0);
  });

  it("shows fixed failure prose, not exception bytes, and never retries deployment automatically", async () => {
    send.mockImplementation((method) => method === "POST"
      ? Promise.reject(new Error("synthetic-secret /unit-private/token")) : Promise.resolve(idle));
    await mount(); await click("Deploy"); await click("Deploy whole-project");
    expect(text(host!.tree)).toMatch(/could not|did not finish|failed/i);
    expect(text(host!.tree)).not.toContain("synthetic-secret");
    expect(text(host!.tree)).not.toContain("/unit-private");
    await vi.advanceTimersByTimeAsync(10_000); await host!.settle();
    expect(posts()).toHaveLength(1);
  });

  it.each([null, "javascript:alert(1)", "http://synthetic@127.0.0.1:4231/", "http://127.0.0.1:4231/?secret=x"])
  ("never links unsafe or missing success address %s", async (url) => {
    send.mockResolvedValue({ ...done, url });
    await mount(); await click("Deploy");
    expect(elements(host!.tree, (element) => element.type === "a")).toHaveLength(0);
    expect(text(host!.tree)).toMatch(/no address|without.*address/i);
  });
});

describe("App Schedules visibility", () => {
  it.each(["omega serve"])("shows Schedules for omega serve (%s)", async (name) => {
    Object.assign(context.connection.info, { server: { name, version: "test" } });
    await mount();
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Schedules"))
      .toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });
  it("does not guess server mode when server information is absent", async () => {
    await mount();
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Schedules")).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
});

const access = "row51-synthetic-deployment-access";
const tokenGets = () => send.mock.calls.filter(([, path]) => path.startsWith("/studio/v1/deploy/token"));
function withToken(response: Promise<unknown> = Promise.resolve({ token: access })) {
  send.mockImplementation((_method, path) => path.startsWith("/studio/v1/deploy/token") ? response as Promise<Snapshot> : Promise.resolve(done));
}
describe("explicit deployment credential gestures", () => {
  it("shows truthful remote target and HTTPS proxy link without prefetch", async () => {
    send.mockResolvedValue({ ...done, target: "self-hosted", url: "https://agent.example/proxy/app" } as Snapshot);
    await mount(); await click("Deploy");
    expect(text(host!.tree)).toContain("Self-hosted");
    expect(text(host!.tree)).not.toContain("Docker for this project");
    expect(elements(host!.tree, (element) => element.type === "a").map((element) => element.props.href)).toContain("https://agent.example/proxy/app");
    expect(tokenGets()).toHaveLength(0);
  });
  it("only Show or Copy reads tokens and Hide clears plaintext", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      withToken(); await mount(); await click("Deploy");
      expect(tokenGets()).toHaveLength(0); expect(text(host!.tree)).not.toContain(access);
      await click("Show token");
      expect(tokenGets()).toEqual([["GET", "/studio/v1/deploy/token?attempt=1&attemptId=row51-attempt-a"]]);
      expect(text(host!.tree)).toContain(access); expect(writeText).not.toHaveBeenCalled();
      await click("Hide token"); expect(text(host!.tree)).not.toContain(access);
      await click("Copy token"); expect(writeText).toHaveBeenCalledTimes(1); expect(writeText).toHaveBeenCalledWith(access);
      expect(text(host!.tree)).not.toContain(access);
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(["start", "connection", "epoch", "close"])("ignores delayed reveal across %s", async (change) => {
    const pending = deferred<{ token: string }>(); withToken(pending.promise);
    await mount(); await click("Deploy"); await click("Show token");
    if (change === "start") { send.mockImplementation((method) => method === "POST" ? new Promise(() => undefined) : Promise.resolve(done)); await click("Deploy again"); }
    if (change === "connection") { const connection = freshConnection(); context = { connection, gate: connection.gate, epoch: 2 }; host!.render(); await host!.settle(); }
    if (change === "epoch") { context.connection.epoch++; context.epoch++; host!.render(); await host!.settle(); }
    if (change === "close") await clickClose();
    pending.resolve({ token: access }); await host!.settle();
    expect(text(host!.tree)).not.toContain(access);
  });
  it("clears a revealed token before a new deploy and reports fixed unavailable text", async () => {
    withToken(); await mount(); await click("Deploy"); await click("Show token");
    expect(text(host!.tree)).toContain(access);
    const accepted = deferred<Snapshot>();
    const next = { ...done, attempt: 2, attemptId: "row51-attempt-b" };
    send.mockImplementation((method) => method === "POST" ? accepted.promise : Promise.resolve(done));
    await click("Deploy again"); expect(text(host!.tree)).not.toContain(access);
    await clickClose(); await click("Deploy");
    expect(elements(host!.tree, (element) => element.type === "button" && text(element) === "Show token")).toHaveLength(0);
    expect(tokenGets()).toHaveLength(1); expect(posts()).toHaveLength(1);
    await clickClose();
    accepted.resolve(next); await host!.settle();
    send.mockImplementation((_method, path) => path.startsWith("/studio/v1/deploy/token") ? Promise.reject(new Error("row51-private-failure")) : Promise.resolve(next));
    await click("Deploy"); await click("Show token");
    expect(text(host!.tree)).toContain("Deployment token unavailable. Only a newly issued remote token can be shown here.");
    expect(text(host!.tree)).not.toContain("row51-private-failure");
    expect(text(host!.tree)).not.toContain(access);
    expect(tokenGets().at(-1)).toEqual(["GET", "/studio/v1/deploy/token?attempt=2&attemptId=row51-attempt-b"]);
    expect(posts()).toHaveLength(1);
  });
});

it.each(["shown", "pending-show", "pending-copy"])("invalidates %s token on same-counter attempt identity change", async (mode) => {
  const pending = deferred<{ token: string }>();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    send.mockRejectedValueOnce(new Error("synthetic status failure"));
    await mount(); await click("Deploy");
    // Retain the status-read gesture to deliver a second snapshot in the same panel scope.
    const refresh = button("Try again").props.onClick!;
    withToken(mode === "shown" ? Promise.resolve({ token: access }) : pending.promise);
    refresh(); host!.render(); await host!.settle();
    await click(mode === "pending-copy" ? "Copy token" : "Show token");
    if (mode === "shown") expect(text(host!.tree)).toContain(access);
    send.mockResolvedValue({ ...done, attemptId: "row51-attempt-b" });
    refresh(); host!.render(); await host!.settle();
    pending.resolve({ token: access }); await host!.settle();
    expect(text(host!.tree)).not.toContain(access);
    expect(writeText).not.toHaveBeenCalled();
    withToken();
    await click("Show token");
    expect(tokenGets().at(-1)).toEqual(["GET", "/studio/v1/deploy/token?attempt=1&attemptId=row51-attempt-b"]);
  } finally { vi.unstubAllGlobals(); }
});
it.each([undefined, ""])("does not read a token when snapshot identity is %s", async (attemptId) => {
  const snapshot: Snapshot = { ...done };
  if (attemptId === undefined) delete snapshot.attemptId; else snapshot.attemptId = attemptId;
  send.mockResolvedValue(snapshot);
  await mount(); await click("Deploy");
  await click("Show token"); await click("Copy token");
  expect(tokenGets()).toHaveLength(0);
  expect(text(host!.tree)).not.toContain(access);
});
