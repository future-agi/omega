// @vitest-environment jsdom
// Under omega serve for a project (no deployment stamp, no deploy capability), deployment:stop refusal lines and the caller
// popover's deployment:stop row name this server; on a deployment's own info and with no info, they name the deployment.
// Deterministic unit and component checks in jsdom; not browser evidence.
import { STUDIO_CALLER_ABILITIES, StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callerRefusedReason, isRefusalWords, OPERATOR_ONLY_ABILITIES, refusedOnAttempt, refusedReason } from "./caller-may.js";
import { CallerPopover } from "./CallerPopover.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";

function infoFor(options: {
  readonly server?: "omega serve" | "omega dev";
  readonly deployment?: { readonly name: string; readonly revision: number } | null;
  readonly capabilities?: readonly string[];
  readonly caller?: StudioCaller | null;
} = {}): StudioInfo {
  return {
    protocol: "studio-protocol/1.0",
    supported: ["1.0"],
    server: { name: options.server ?? "omega serve", version: "0.0.1" },
    project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
    capabilities: options.capabilities ?? ["runs", "threads", "presets", "prices"],
    store: { kind: "memory", location: null, deletesRuns: true },
    tracing: { futureAgi: "off" },
    docs: { openapi: null, html: null },
    limits: { maxBodyBytes: 1024, outputTruncationBytes: false },
    deployment: options.deployment ?? null,
    ...(options.caller === undefined ? {} : { caller: options.caller })
  };
}

const VIEWER: StudioCaller = { name: "Vera Viewer", kind: "user", id: "u_vera", may: [] };
const STOPPER: StudioCaller = { name: "Ada Lovelace", kind: "user", id: "u_ada", may: ["run", "deployment:stop"] };
const WALK = { name: "walk", revision: 3 } as const;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
function unmountPopover(): void {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
}
afterEach(() => {
  unmountPopover();
  forgetRefusals();
  vi.restoreAllMocks();
});

async function renderPopover(caller: StudioCaller, serverInfo: StudioInfo | undefined): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  if (serverInfo === undefined) {
    await act(async () => root!.render(<CallerPopover caller={caller} capabilities={["runs"]} close={() => undefined} signOut={() => undefined} />));
    return host;
  }
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(serverInfo);
  await connection.probe();
  await act(async () => root!.render(
    <ConnectionProvider connection={connection}>
      <CallerPopover caller={caller} capabilities={[...serverInfo.capabilities]} close={() => undefined} signOut={() => undefined} />
    </ConnectionProvider>
  ));
  return host;
}

const items = (page: HTMLElement, testId: string) => [...page.querySelectorAll(`[data-testid="${testId}"] li`)].map((item) => item.textContent ?? "");

describe("deployment:stop refusal line under project serve", () => {
  it("names this server under project serve and the deployment on a deployment's own info or with no info", () => {
    const projectServe = infoFor({ deployment: null, caller: VIEWER });
    const deploymentOwn = infoFor({ deployment: WALK, caller: VIEWER });
    const devServer = infoFor({ server: "omega dev", deployment: null, caller: VIEWER });
    const withDeployCap = infoFor({ deployment: null, capabilities: ["runs", "deploy"], caller: VIEWER });

    expect(callerRefusedReason("deployment:stop", projectServe)).toBe("Only the server operator can stop this server");
    expect(callerRefusedReason("deployment:stop", deploymentOwn)).toBe("Only the server operator can stop the deployment");
    expect(callerRefusedReason("deployment:stop", undefined)).toBe("Only the server operator can stop the deployment");
    expect(callerRefusedReason("deployment:stop")).toBe("Only the server operator can stop the deployment");
    expect(callerRefusedReason("deployment:stop", devServer)).toBe("Only the server operator can stop the deployment");
    expect(callerRefusedReason("deployment:stop", withDeployCap)).toBe("Only the server operator can stop the deployment");
    expect(callerRefusedReason("deployment:deploy", projectServe)).toBe("Only the server operator can deploy");

    expect(refusedReason(projectServe, "deployment:stop")).toBe("Only the server operator can stop this server");
    expect(refusedReason(deploymentOwn, "deployment:stop")).toBe("Only the server operator can stop the deployment");
    expect(refusedReason(undefined, "deployment:stop")).toBeNull();
  });

  it("uses this server in refusedOnAttempt for a 403 on deployment:stop under project serve", () => {
    const forbidden = new StudioClientError(403, "forbidden", "Operator only");
    const projectServeViewer = infoFor({ deployment: null, caller: VIEWER });
    const projectServeAllowed = infoFor({ deployment: null, caller: STOPPER });
    const deploymentViewer = infoFor({ deployment: WALK, caller: VIEWER });

    const refused = refusedOnAttempt(forbidden, "deployment:stop", projectServeViewer);
    expect(refused).toBe("Only the server operator can stop this server");
    expect(isRefusalWords(refused)).toBe(true);
    expect(refusedOnAttempt(forbidden, "deployment:stop", projectServeAllowed)).toBe("Only the server operator can stop this server. Operator only.");
    expect(refusedOnAttempt(forbidden, "deployment:stop", deploymentViewer)).toBe("Only the server operator can stop the deployment");
  });
});

describe("CallerPopover deployment:stop row under project serve", () => {
  it("reads Stop this server in You can and You can't under project serve", async () => {
    const mayPage = await renderPopover(STOPPER, infoFor({ deployment: null, caller: STOPPER }));
    expect(items(mayPage, "caller-may")).toContain("Stop this server");
    expect(items(mayPage, "caller-may")).not.toContain("Stop the deployment");

    unmountPopover();

    const refusedPage = await renderPopover(VIEWER, infoFor({ deployment: null, caller: VIEWER }));
    expect(items(refusedPage, "caller-refused")).toContain("Stop this server — Only the server operator can stop this server");
    expect(items(refusedPage, "caller-refused")).not.toContain("Stop the deployment — Only the server operator can stop the deployment");
  });

  it("keeps the operator-only summary aligned under project serve", async () => {
    const editorMay = STUDIO_CALLER_ABILITIES.filter((ability) => !OPERATOR_ONLY_ABILITIES.has(ability));
    const editor: StudioCaller = { name: "Grace Hopper", kind: "user", id: "u_grace", may: editorMay };
    const page = await renderPopover(editor, infoFor({ deployment: null, caller: editor }));
    expect(page.querySelector('[data-testid="caller-summary"]')?.textContent).toBe(
      "You can do everything this page offers. Deploying, stopping this server, an agent's code and trying a call are kept for the server's operator."
    );
  });

  it("reads Stop the deployment on a deployment's own info and with no info", async () => {
    const deploymentMay = await renderPopover(STOPPER, infoFor({ deployment: WALK, caller: STOPPER }));
    expect(items(deploymentMay, "caller-may")).toContain("Stop the deployment");

    unmountPopover();

    const deploymentRefused = await renderPopover(VIEWER, infoFor({ deployment: WALK, caller: VIEWER }));
    expect(items(deploymentRefused, "caller-refused")).toContain("Stop the deployment — Only the server operator can stop the deployment");

    unmountPopover();

    const noInfoMay = await renderPopover(STOPPER, undefined);
    expect(items(noInfoMay, "caller-may")).toContain("Stop the deployment");
  });
});
