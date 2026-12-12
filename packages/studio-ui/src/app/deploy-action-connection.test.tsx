// Exercise the real connection through the existing hook lifecycle host, not an arrow-function connection stub.
// Unit interaction evidence only: browser, focus and Docker acceptance remain separate.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { DeployAction } from "./DeployAction.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }),
  useOptionalConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch })
}));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

type Props = { children?: ReactNode; onClick?: () => void; role?: string; disabled?: boolean };
const info = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], capabilities: ["deploy"],
  project: { name: "whole-project", source: "manifest", entries: 1, loadErrors: 0 }
};
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
const http = vi.fn<typeof fetch>();
let connection: StudioConnection;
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

// The panel is a separate chunk its first Deploy press imports; each click waits for that import to settle.
beforeAll(() => vi.dynamicImportSettled());

beforeEach(() => {
  http.mockReset();
  http.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/studio/v1/info") return new Response(JSON.stringify(info), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/studio/v1/deploy") return new Response(JSON.stringify(idle), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/studio/v1/entries") return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/studio/v1/deployments") return new Response(JSON.stringify({ deployments: [] }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`Unexpected fixture request: ${path}`);
  });
  vi.stubGlobal("fetch", http);
  connection = new StudioConnection("http://127.0.0.1:4190", undefined);
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Deploy with a real StudioConnection", () => {
  it("opens without a binding exception and renders confirmation without POST", async () => {
    expect((await connection.probe()).kind).toBe("ready");
    host = new ActionHost(() => <DeployAction />);
    await host.settle();
    expect(http).toHaveBeenCalledTimes(1);

    // ActionHost invokes the same detached subscribe callback that useSyncExternalStore receives.
    expect(() => { button("Deploy").props.onClick!(); host!.render(); }).not.toThrow();
    await vi.dynamicImportSettled();
    await host.settle();
    expect(elements(host.tree, (element) => element.props.role === "dialog")).toHaveLength(1);
    expect(text(host.tree)).toContain("Docker");
    expect(text(host.tree)).toContain("whole project");
    expect(text(host.tree)).toContain("Ready to deploy.");
    expect(button("Deploy whole-project").props.disabled).not.toBe(true);
    const calls = http.mock.calls.map(([input, init]) => [init?.method ?? "GET", new URL(String(input)).pathname]);
    expect(calls.slice(0, 2)).toEqual([["GET", "/studio/v1/info"], ["GET", "/studio/v1/deploy"]]);
    expect(calls.every(([method]) => method === "GET")).toBe(true);
    expect(http.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("keeps detached identity subscription stable, notifies synchronously and unsubscribes", async () => {
    const subscribe = connection.subscribeIdentity;
    const initialApi = connection.api;
    const observed: StudioConnection["api"][] = [];
    const stop = subscribe(() => { observed.push(connection.api); });
    const probing = connection.useKey("unit-replacement");
    expect(observed).toEqual([connection.api]);
    expect(observed[0]).not.toBe(initialApi);
    expect(connection.subscribeIdentity).toBe(subscribe);
    expect((await probing).kind).toBe("ready");
    stop();
    stop(); // React cleanup can safely be repeated.
    expect((await connection.useKey("unit-next")).kind).toBe("ready");
    expect(observed).toHaveLength(1);
    expect(connection.subscribeIdentity).toBe(subscribe);
  });
});

it("uses the real authenticated connection for an explicit token read and retires it on identity change", async () => {
  const secret = "row51-synthetic-real-client-token";
  http.mockImplementation(async (input) => {
    const url = new URL(String(input));
    const body = url.pathname === "/studio/v1/info" ? info : url.pathname === "/studio/v1/deploy/token" ? { token: secret }
      : { attemptId: "row51-real-client-attempt", attempt: 1, version: 2, state: "succeeded", logs: [], url: "https://agent.example/proxy" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  expect((await connection.useKey("row51-synthetic-studio-key")).kind).toBe("ready");
  host = new ActionHost(() => <DeployAction />); await host.settle();
  button("Deploy").props.onClick!(); host.render(); await host.settle();
  expect(http.mock.calls.some(([input]) => String(input).includes("/deploy/token"))).toBe(false);
  button("Show token").props.onClick!(); host.render(); await host.settle();
  expect(text(host.tree)).toContain(secret);
  const read = http.mock.calls.find(([input]) => String(input).includes("/deploy/token"))!;
  expect(new URL(String(read[0])).search).toBe("?attempt=1&attemptId=row51-real-client-attempt");
  expect(new Headers(read[1]?.headers).get("authorization")).toBe("Bearer row51-synthetic-studio-key");
  const changing = connection.useKey("row51-synthetic-replacement");
  host.render(); expect(text(host.tree)).not.toContain(secret);
  await changing; await host.settle(); expect(text(host.tree)).not.toContain(secret);
});
