// Source-authored contract tests. ActionHost is the existing synthetic hook host, not a browser.
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { ActionScope } from "./read-lifetime.js";
import { projectOwnerFor } from "./project-owner.js";
import { projectRead, sameRereadToken, useRereadAdmission, useRereadStream, type RereadAdmission, type RereadToken, type RereadStreamAdmission, type RereadStreamAttempt } from "./reread-admission.js";
import type { StudioConnection } from "../connection/connection.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context }));

type Gate = { kind: "ready" | "unreachable" };
function makeConnection() {
  const listeners = new Set<() => void>();
  const identityListeners = new Set<() => void>();
  return {
    subscribeIdentity: vi.fn((listener: () => void) => { identityListeners.add(listener); return () => { identityListeners.delete(listener); }; }),
    identityListeners,
    api: {}, epoch: 1, gate: { kind: "ready" } as Gate,
    info: { project: { name: "fixture-a", source: "manifest" } },
    subscribe: vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }),
    emit: () => { for (const listener of listeners) listener(); },
    // These must never be used to turn a reread into authority renewal or server mutation.
    probe: vi.fn(), useKey: vi.fn(), call: vi.fn(), report: vi.fn(),
    listeners
  };
}
let context: { connection: ReturnType<typeof makeConnection>; epoch: number; gate: Gate };
let entity: string, target: string;
let ancestor: { enabled: boolean; current(): boolean };
let currentAncestor: boolean;
let latest: RereadAdmission<number>;
let host: ActionHost | undefined;
let request: ReturnType<typeof vi.fn<(api: unknown, signal: AbortSignal) => Promise<readonly number[]>>>;
let admitted: ReturnType<typeof vi.fn<() => void>>;
let count: number;
let recovery: { current: object | undefined };
function Witness() {
  latest = useRereadAdmission({ entity, target, request, onAdmitted: admitted });
  return null;
}
function mount() {
  host = new ActionHost(() => createElement(ActionScope.Provider, { value: ancestor }, createElement(Witness)));
}
function render() { host!.render(); }
function connectionChange(field: "apiIdentity" | "epoch" | "projectOwner" | "readiness") {
  const connection = context.connection;
  if (field === "apiIdentity") connection.api = {};
  if (field === "epoch") connection.epoch += 1;
  if (field === "projectOwner") connection.info = { project: { name: "fixture-b", source: "manifest" } };
  if (field === "readiness") connection.gate = { kind: "unreachable" };
  context.epoch = connection.epoch; context.gate = connection.gate;
  connection.emit();
}
beforeEach(() => {
  const connection = makeConnection();
  context = { connection, epoch: connection.epoch, gate: connection.gate };
  entity = "surface-a"; target = "target-a";
  currentAncestor = true; ancestor = { enabled: true, current: () => currentAncestor };
  count = 0; recovery = { current: undefined };
  request = vi.fn<(api: unknown, signal: AbortSignal) => Promise<readonly number[]>>(async () => [1]);
  admitted = vi.fn(() => { count += 1; recovery.current = {}; });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

const fields = ["owner", "apiIdentity", "epoch", "projectOwner", "readiness", "target"] as const;
describe("reread admission", () => {
  it("RA01", async () => {
    mount(); const captured = latest.token;
    expect(captured.owner === 0 && captured.apiIdentity === context.connection.api, "existing owner and API captured").toBe(true);
    expect(captured.projectOwner === projectOwnerFor(context.connection as never), "canonical project owner reused").toBe(true);
    expect(captured.epoch === context.epoch && captured.readiness === "ready" && captured.target === target, "all render fields captured").toBe(true);
    expect(Object.isFrozen(captured) && sameRereadToken(captured, { ...captured }), "immutable matching token").toBe(true);
    const result = latest.reread(); render();
    expect(result !== undefined && latest.state.state === "loading", "admitted pending read").toBe(true);
    expect(count === 1 && recovery.current !== undefined && request.mock.calls.length === 1, "admitted effects happen once").toBe(true);
    expect(request.mock.calls[0]?.[0] === captured.apiIdentity, "request uses captured API").toBe(true);
    const outcome = await result; await host!.settle();
    expect(outcome?.state === "ready" && latest.state.state === "ready", "completed admitted read").toBe(true);
    expect(latest.token === captured && !latest.projection.empty, "no display retarget").toBe(true);
  });

  it.each(fields)("RA02-%s", (field) => {
    mount(); const token = latest.token;
    const changed = { ...token, [field]: field === "readiness" ? "unreachable" : field === "target" ? "target-b" : field === "owner" || field === "epoch" ? token[field] + 1 : {} } as RereadToken;
    expect(sameRereadToken(token, changed), "each captured field is required").toBe(false);
  });

  it("RA03", () => {
    mount(); const captured = latest.reread;
    render();
    expect(captured === latest.reread && latest.current(), "unchanged committed render keeps the admitted callback").toBe(true);
  });
});

// Separate case bodies keep each retained callback test independent of ordering.
describe("retained render callbacks", () => {
  it.each(fields)("RA04-%s", async (field) => {
    mount(); const old = latest.reread;
    if (field === "owner") { entity = "surface-b"; render(); }
    else if (field === "target") { target = "target-b"; render(); }
    else connectionChange(field);
    const before = latest.state, beforeRecovery = recovery.current;
    expect(old() === undefined, "obsolete action not admitted").toBe(true);
    expect(count === 0 && recovery.current === beforeRecovery && request.mock.calls.length === 0 && admitted.mock.calls.length === 0, "no counter recovery or request effects").toBe(true);
    expect(!host!.dirty && latest.state === before, "no state scheduled by refusal").toBe(true);
    render(); await host!.settle();
    expect(latest.state.state === "superseded", "no fabricated loading or empty result").toBe(true);
  });

  it("RA05", async () => {
    context.connection.gate = { kind: "unreachable" }; context.gate = context.connection.gate;
    mount(); const away = latest.reread;
    expect(away() === undefined && request.mock.calls.length === 0, "matching but unready token refuses").toBe(true);
    context.connection.gate = { kind: "ready" }; context.gate = context.connection.gate;
    context.connection.epoch += 1; context.epoch = context.connection.epoch; render();
    expect(away() === undefined && count === 0, "ready return does not revive away callback").toBe(true);
    expect((await latest.reread())?.state === "ready", "fresh ready callback works").toBe(true);
  });

  it("RA06", () => {
    mount(); const old = latest.reread;
    target = "target-b"; render(); target = "target-a"; render();
    expect(old() === undefined && count === 0, "A-B-A cannot revive retired action scope").toBe(true);
    const fresh = latest.reread; host!.unmount();
    expect(fresh() === undefined && count === 0, "unmount retires admission").toBe(true);
  });

  it("RA07", () => {
    mount(); currentAncestor = false;
    expect(latest.reread() === undefined && count === 0, "existing ancestor authority gates invocation").toBe(true);
    currentAncestor = true; ancestor = { enabled: false, current: () => true }; render();
    expect(latest.reread() === undefined && count === 0, "render-time ancestor denial is not renewed").toBe(true);
  });
});

describe("read lifetimes and projection", () => {
  it.each(fields)("RA08-%s", async (field) => {
    const pending = deferred<readonly number[]>(); request.mockImplementation(() => pending.promise);
    mount(); const outcome = latest.reread()!; render();
    const signal = request.mock.calls[0]![1];
    if (field === "owner") { entity = "surface-b"; render(); }
    else if (field === "target") { target = "target-b"; render(); }
    else { connectionChange(field); render(); }
    expect((await outcome).state === "superseded" && signal.aborted, "revocation settles without waiting for transport").toBe(true);
    expect(latest.state.state === "superseded" && !latest.projection.busy && !latest.projection.empty && latest.projection.status === null, "aborted is silent and not loading or empty").toBe(true);
    pending.resolve([]); await host!.settle();
    expect(latest.state.state === "superseded" && !latest.projection.empty, "late empty completion cannot settle the new owner").toBe(true);
  });

  it.each(["resolve", "reject"] as const)("RA09-%s", async (completion) => {
    const pending = deferred<readonly number[]>(); request.mockImplementationOnce(() => pending.promise);
    mount(); const first = latest.reread()!; render();
    target = "target-b"; render();
    request.mockResolvedValue([2]); const second = latest.reread()!;
    expect((await second).state === "ready", "new owner settles").toBe(true);
    await host!.settle(); const settled = latest.state;
    if (completion === "resolve") pending.resolve([]); else pending.reject(new Error("fixture"));
    await host!.settle();
    expect((await first).state === "superseded" && latest.state === settled, "obsolete success or error cannot overwrite new result").toBe(true);
  });

  it("RA10", async () => {
    const pending = deferred<readonly number[]>(); request.mockImplementationOnce(() => pending.promise);
    mount(); const first = latest.reread()!; render(); const oldSignal = request.mock.calls[0]![1];
    request.mockResolvedValue([]); const second = latest.reread()!;
    expect((await first).state === "superseded" && oldSignal.aborted, "new admitted attempt supersedes prior attempt").toBe(true);
    expect((await second).state === "ready", "completed empty is ready").toBe(true);
    await host!.settle();
    expect(latest.projection.empty && latest.state.state === "ready", "only completed read projects empty").toBe(true);
    pending.resolve([1]); await host!.settle();
    expect(latest.projection.empty, "older rows cannot replace the newer empty result").toBe(true);
  });

  it("RA11", async () => {
    const pending = deferred<readonly number[]>(); request.mockImplementation(() => pending.promise);
    mount(); const outcome = latest.reread()!; render(); host!.unmount();
    expect((await outcome).state === "superseded" && request.mock.calls[0]![1].aborted, "unmount releases in-flight custody").toBe(true);
    expect(context.connection.listeners.size === 0, "subscription released").toBe(true);
    pending.resolve([]); await Promise.resolve();
  });

  it("RA12", async () => {
    mount();
    expect(latest.projection.status === null && !latest.projection.empty && !latest.projection.busy, "no admitted read means no local status").toBe(true);
    const pending = deferred<readonly number[]>(); request.mockImplementationOnce(() => pending.promise);
    const outcome = latest.reread()!; render();
    expect(latest.projection.state === "loading" && latest.projection.busy && !latest.projection.empty, "pending projection").toBe(true);
    pending.reject(new Error("fixture"));
    expect((await outcome).state === "error", "current failure settles as error").toBe(true);
    await host!.settle();
    expect(latest.projection.state === "error" && !latest.projection.busy && !latest.projection.empty, "error is not empty").toBe(true);
    const superseded = projectRead<number>({ state: "superseded" });
    expect(superseded.state === "superseded" && superseded.status === null && !superseded.busy && !superseded.empty && superseded.rows === undefined, "superseded mapping carries no rows or announcement").toBe(true);
  });

  it("RA13", async () => {
    mount(); const owner = latest.token.owner, project = latest.token.projectOwner;
    await latest.reread(); await host!.settle();
    expect(latest.token.owner === owner && latest.token.projectOwner === project, "reread preserves existing display ownership").toBe(true);
    const connection = context.connection;
    expect(connection.probe.mock.calls.length + connection.useKey.mock.calls.length + connection.call.mock.calls.length + connection.report.mock.calls.length === 0, "no renewal or side-channel connection operation").toBe(true);
  });

  it("RA14", async () => {
    admitted.mockImplementation(() => { count += 1; connectionChange("readiness"); });
    mount(); const outcome = latest.reread()!;
    expect((await outcome).state === "superseded" && request.mock.calls.length === 0, "reentrant revocation prevents dispatch").toBe(true);
  });

  it("RA15", async () => {
    const pending = deferred<readonly number[]>(); request.mockImplementation(() => pending.promise);
    mount(); const outcome = latest.reread()!; render();
    // Do not emit or rerender: completion must still consult the live connection.
    context.connection.api = {}; pending.resolve([]);
    expect((await outcome).state === "superseded", "live API fence at completion").toBe(true);
    await host!.settle();
    expect(!latest.projection.empty, "stale empty never projects as ready").toBe(true);
  });

});

let streaming: RereadStreamAdmission<number>;
let open: (api: StudioConnection["api"], attempt: RereadStreamAttempt<number>) => { readonly done: Promise<void> };
function StreamWitness() { streaming = useRereadStream({ entity, target, open, onAdmitted: admitted }); return null; }
function mountStream() { host = new ActionHost(() => createElement(ActionScope.Provider, { value: ancestor }, createElement(StreamWitness))); }
function streamFixture() {
  const transport = deferred<void>();
  const attempts: RereadStreamAttempt<number>[] = [];
  open = (_api, attempt) => { attempts.push(attempt); return { done: transport.promise }; };
  mountStream();
  return { transport, attempts };
}

describe("stream attempt lifetime", () => {
  it("RS01", async () => {
    const { transport } = streamFixture(); const attempt = streaming.reread()!; render();
    let ended = false; void attempt.done.then(() => { ended = true; });
    expect(streaming.state.state === "loading" && !streaming.projection.empty, "startup is not replay completion").toBe(true);
    let applied = 0;
    expect(attempt.frame(() => { applied += 1; }) && !attempt.update([1]), "replay frames admitted but not projected as settled before barrier").toBe(true);
    expect(attempt.replayed([]), "explicit replay barrier admitted").toBe(true); await host!.settle();
    expect(streaming.state.state === "ready" && streaming.projection.empty && !ended && !attempt.signal.aborted && attempt.current(), "replay barrier settles the snapshot not the lifetime").toBe(true);
    expect(attempt.frame(() => { applied += 1; attempt.update([2]); }), "live frame accepted after replay").toBe(true); render();
    expect(applied === 2 && streaming.projection.rows?.[0] === 2 && !streaming.projection.empty, "live frame updates current rows").toBe(true);
    expect(!attempt.replayed([]), "duplicate barrier cannot overwrite live rows").toBe(true);
    transport.resolve(); await host!.settle();
    expect((await attempt.done).state === "ended" && !attempt.current() && attempt.signal.aborted && !attempt.frame(() => { applied += 1; }), "normal end releases frame and transport custody").toBe(true);
    expect(streaming.projection.rows?.[0] === 2 && applied === 2, "normal end retains the completed snapshot").toBe(true);
  });

  it.each(fields)("RS02-%s", async (field) => {
    const { transport } = streamFixture(); const attempt = streaming.reread()!;
    attempt.replayed([1]); render();
    if (field === "owner") { entity = "surface-b"; render(); }
    else if (field === "target") { target = "target-b"; render(); }
    else connectionChange(field);
    expect(attempt.signal.aborted, "mid-stream ownership or readiness revokes immediately").toBe(true);
    await host!.settle();
    let applied = 0;
    expect((await attempt.done).state === "superseded" && !attempt.frame(() => { applied += 1; }) && !attempt.update([]), "obsolete frame rejected after replay").toBe(true);
    expect(applied === 0 && streaming.state.state === "superseded" && !streaming.projection.empty && !streaming.projection.busy && streaming.projection.status === null, "superseded stream is neither empty nor loading").toBe(true);
    transport.reject(new Error("fixture")); await host!.settle();
    expect(streaming.state.state === "superseded", "late transport failure cannot resurrect stream").toBe(true);
  });

  it("RS03", async () => {
    streamFixture(); const first = streaming.reread()!; first.replayed([1]); render();
    const second = streaming.reread()!; second.replayed([2]); render();
    let applied = 0;
    expect((await first.done).state === "superseded" && first.signal.aborted && !first.frame(() => { applied += 1; }) && !first.update([]), "same-token reread retires the old attempt not just the render token").toBe(true);
    expect(second.current() && streaming.projection.rows?.[0] === 2 && applied === 0, "new attempt owns frame delivery").toBe(true);
    host!.unmount();
    expect((await second.done).state === "superseded" && second.signal.aborted && !second.current(), "unmount retires a replayed lifetime").toBe(true);
    expect(context.connection.listeners.size === 0 && context.connection.identityListeners.size === 0, "both subscriptions released").toBe(true);
  });

});
