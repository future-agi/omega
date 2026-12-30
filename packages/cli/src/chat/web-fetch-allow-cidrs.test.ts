/** `chat.webFetch.allowCidrs` reaches Omega's own fetcher: an address in a range it names is fetched, and no card refuses it first. */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, LocalSandbox } from "@omega/core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { ChatConfig } from "./config.js";
import { createChatToolRuntime, type ChatToolRuntime } from "./tool-runtime.js";
import { extractWebFetchTargets, webFetchTargetRefusal } from "./web-fetch-egress-gate.js";

let server: Server;
let base = "";
let root = "";
const runtimes: ChatToolRuntime[] = [];

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" }).end("a page of the own network");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  if (root !== "") rmSync(root, { recursive: true, force: true });
  root = "";
});

/** What `web_fetch` gives the model for `url`, with Omega's own fetcher and no proxy. */
async function fetchWith(config: ChatConfig, env: NodeJS.ProcessEnv = {}): Promise<string> {
  root = mkdtempSync(path.join(tmpdir(), "omega-allow-cidrs-"));
  const runtime = await createChatToolRuntime({
    provider: new EchoModelProvider(),
    config,
    workspaceRoot: root,
    io: { env },
    json: true,
    isTty: false,
    buildBaseTools: () => [],
    loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
    discoverPlatformTools: async () => ({ tools: [], notes: [] }),
  });
  runtimes.push(runtime);
  const tool = runtime.tools.find(({ name }) => name === "web_fetch")!;
  try {
    const result: unknown = await tool.execute({ url: base }, {
      sandbox: new LocalSandbox({ mode: "local", root, confineShell: "off" }),
      runId: "r",
      agentId: "a",
      turn: 1,
    } as never);
    return JSON.stringify(result);
  } catch (error) {
    return String(error);
  }
}

it("the gate refuses only what is no http(s) address before the card; a private address is asked about", () => {
  const refusal = (url: string) =>
    webFetchTargetRefusal(extractWebFetchTargets("web_fetch", { url })[0]!);
  expect(refusal("http://10.0.0.5/")).toBeUndefined();
  expect(refusal(base)).toBeUndefined();
  expect(refusal("file:///etc/hosts")).toBe("web_fetch requires an absolute http(s) URL.");
});

it("fetches an address in a range of chat.webFetch.allowCidrs", { timeout: 30_000 }, async () => {
  expect(await fetchWith({ webFetch: { allowCidrs: ["127.0.0.1/32"] } })).toContain(
    "a page of the own network",
  );
});

it("fetches an address in a range of OMEGA_WEB_FETCH_ALLOW_CIDRS", {
  timeout: 30_000,
}, async () => {
  expect(await fetchWith({}, { OMEGA_WEB_FETCH_ALLOW_CIDRS: "127.0.0.1/32" })).toContain(
    "a page of the own network",
  );
});

it("refuses that address without the setting, and names it", { timeout: 30_000 }, async () => {
  const outcome = await fetchWith({});
  expect(outcome).not.toContain("a page of the own network");
  expect(outcome).toContain("chat.webFetch.allowCidrs");
});
