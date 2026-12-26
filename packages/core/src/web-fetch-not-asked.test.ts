/** `web_fetch` refuses this computer and its own network by the address alone. Nobody is asked about such an address: the model gets the tool's own refusal at once, which names the setting. Nothing here reaches a network. */
import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, Message, ToolApprovalRequest } from "./types.js";
import { createHttpWebFetchPort, createWebFetchTool, type WebFetchPort } from "./web-research.js";

/** A port that reaches nothing: each look-up and each request is noted and fails. */
function portOf(options: Parameters<typeof createHttpWebFetchPort>[0] = {}) {
  const reached: string[] = [];
  const port = createHttpWebFetchPort({
    env: {},
    dnsLookupImpl: (hostname) => {
      reached.push(`look-up ${hostname}`);
      return Promise.reject(new Error("no name"));
    },
    nativeRequestImpl: ({ url }) => {
      reached.push(`request ${url.href}`);
      return Promise.reject(new Error("no network"));
    },
    ...options,
  });
  return { port, reached };
}

/** One run in which the model fetches once: the questions, and what the model reads. The answer to each question is no. */
async function run(port: WebFetchPort, args: JsonObject, asks = true) {
  const asked: ToolApprovalRequest[] = [];
  const requests: Message[][] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      generate: ({ messages }) => {
        requests.push([...messages]);
        return Promise.resolve(
          requests.length === 1
            ? { content: "", toolCalls: [{ id: "c", name: "web_fetch", arguments: args }] }
            : { content: "done" },
        );
      },
    }),
    tools: new ToolRegistry().register(createWebFetchTool(port)),
    ...(asks ? { approvalRequired: () => "Each page is asked about." } : {}),
    approveTool: (request) => {
      asked.push(request);
      return Promise.resolve({ approved: false, reason: "no" });
    },
    maxTurns: 3,
  });
  const agent = {
    id: "a",
    name: "a",
    model: "scripted",
    instructions: "Read.",
    tools: ["web_fetch"],
  };
  await runtime.run({ ...agent, sandbox: { mode: "none" } }, { input: "go" });
  return { asked, told: JSON.stringify(requests[1]!.filter(({ role }) => role === "tool")) };
}

const REFUSED = [
  "http://127.0.0.1:3000/",
  "http://localhost:3000/a?b=c",
  "http://app.localhost/",
  "http://[::1]:8080/",
  "http://10.0.0.5/",
  "http://192.168.1.1/",
  "http://169.254.169.254/latest/meta-data/",
  "http://metadata.google.internal/",
  "https://person:word@example.com/",
];

describe("an address that web_fetch refuses by itself", () => {
  it.each(REFUSED)("%s: no question, and what the model reads after a try", async (url) => {
    const { port, reached } = portOf();
    const { asked, told } = await run(port, { url });
    expect(asked).toEqual([]);
    expect(told).toContain("web_fetch failed: Refusing a ");
    expect(told).not.toContain("curl");
    expect(told).toBe((await run(port, { url }, false)).told);
    expect(reached).toEqual([]);
  });

  it("names the setting that opens a range of one's own network", async () => {
    const { told } = await run(portOf().port, { url: "http://10.0.0.5/" });
    expect(told).toContain("chat.webFetch.allowCidrs");
  });

  it.each(["http://localhost:3000/", "http://10.0.0.5/"])(
    "%s behind a proxy: the same, in the words that the tool has there",
    async (url) => {
      const { port, reached } = portOf({
        env: { HTTP_PROXY: "http://proxy.example:8080", HTTPS_PROXY: "http://proxy.example:8080" },
      });
      const { asked, told } = await run(port, { url });
      expect(asked).toEqual([]);
      expect(told).toBe((await run(port, { url }, false)).told);
      expect(reached).toEqual([]);
    },
  );
});

describe("everything else is asked about as before, and nothing is looked up before the answer", () => {
  it.each([
    ["a public page", { url: "https://example.com/" }, {}],
    ["a name that may lead into one's own network", { url: "http://wiki.corp.example/" }, {}],
    [
      "an address that the setting allows",
      { url: "http://10.0.0.5/" },
      { allowCidrs: ["10.0.0.0/24"] },
    ],
    ["a query that cannot be written", { url: "http://10.0.0.5/", query: { a: [] } }, {}],
  ] as const)("%s", async (_name, args, options) => {
    const { port, reached } = portOf(options);
    const { asked } = await run(port, args as unknown as JsonObject);
    expect(asked).toHaveLength(1);
    expect(reached).toEqual([]);
  });

  it("an address for a fetch of the host's own, which decides itself", async () => {
    const { port } = portOf({ fetchImpl: () => Promise.reject(new Error("no network")) });
    expect((await run(port, { url: "http://10.0.0.5/" })).asked).toHaveLength(1);
  });
});
