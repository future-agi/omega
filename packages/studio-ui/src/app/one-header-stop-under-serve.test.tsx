// @vitest-environment jsdom
// Under omega serve the header offers one Stop control: with Deploy refused, DeployAction's "Stop or resume" (with the
// reason when the list refuses it too); otherwise StopAction's "Stop". Deterministic component rendering in jsdom with a
// stand-in connection, not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioCallerAbility } from "@omega/studio-protocol/client";
import { DeployAction } from "./DeployAction.js";
import { StopAction } from "./StopAction.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

function connectionFor(may: readonly StudioCallerAbility[]) {
  const api = { send: vi.fn(async () => ({})), getDeploymentStop: vi.fn(async () => ({ stopped: null })) };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"],
      server: { name: "omega serve", version: "test" }, caller: { kind: "user", name: "Vera", may } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

async function headerStops(may: readonly StudioCallerAbility[]): Promise<string[]> {
  const connection = connectionFor(may);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<header><DeployAction /><StopAction /></header>));
  return [...host.querySelectorAll("button.header-stop")].map((button) => button.textContent ?? "");
}

describe("the header's Stop under omega serve", () => {
  it("is one control when the caller may stop but not deploy", async () => { expect(await headerStops(["deployment:stop"])).toHaveLength(1); });
  it("is one control when the caller may do both", async () => { expect(await headerStops(["deployment:stop", "deployment:deploy"])).toHaveLength(1); });
  it("is one control when the caller may do neither", async () => { expect(await headerStops([])).toHaveLength(1); });
});
