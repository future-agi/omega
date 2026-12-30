// @vitest-environment jsdom
// The society screen's Run: no request goes out before the card is answered, and the request carries its limits.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { GraphRoute } from "../router/routes.js";

const api = vi.hoisted(() => ({
  entry: vi.fn(async () => ({ id: "council", kind: "society", label: "Council" })),
  entrySchemas: vi.fn(async () => ({ input: null, output: null })),
  listThreads: vi.fn(async () => ({ threads: [], total: 0 })),
  countThreads: vi.fn(async () => 0),
  listRuns: vi.fn(async () => ({ runs: [], total: 0, nextOffset: null })),
  createThread: vi.fn(async () => ({ id: "thread-1" })),
  runOnThread: vi.fn(async (_thread: string, _body: { readonly metadata?: unknown }) => ({
    id: "run-1",
  })),
}));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = {
    api,
    call: <T,>(read: (client: typeof api) => Promise<T>) => read(api),
    subscribeIdentity: () => () => undefined,
  };
  const value = { connection, epoch: 0, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
const { SocietyEntryView } = await import("./SocietyEntryView.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
})) as unknown as typeof window.matchMedia;

it("asks before a society starts, and sends the limits with the run", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const noop = () => undefined;
  const route: GraphRoute = {
    kind: "entry",
    entryId: "council",
    runId: undefined,
    xray: false,
  } as GraphRoute;
  const find = <T extends HTMLElement>(id: string) =>
    host.querySelector<T>(`[data-testid="${id}"]`);
  await act(async () => {
    root.render(
      <SocietyEntryView
        route={route}
        entryId="council"
        navigate={noop}
        theme="light"
        onThreadChange={noop}
      />,
    );
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(() => expect(find("input-panel")?.querySelector("form")).toBeTruthy());
  const submit = () =>
    act(async () => {
      find("input-panel")!.querySelector("form")!.requestSubmit();
    });
  await submit();
  await vi.waitFor(() => expect(find("society-launch")).not.toBeNull());
  await act(async () => {
    find("society-launch")!.querySelector<HTMLButtonElement>("button[type=button]")!.click();
  });
  expect(find("society-launch")).toBeNull();
  expect(api.runOnThread).not.toHaveBeenCalled();
  await submit();
  await vi.waitFor(() => expect(find("society-launch-start")).not.toBeNull());
  await act(async () => {
    find("society-launch-start")!.click();
  });
  await vi.waitFor(() => expect(api.runOnThread).toHaveBeenCalledOnce());
  expect(api.runOnThread.mock.calls[0]![1].metadata).toEqual({
    studioSocietyLimits: { maxAgents: 10, tokens: 10_000_000 },
  });
  await act(async () => root.unmount());
  host.remove();
});
