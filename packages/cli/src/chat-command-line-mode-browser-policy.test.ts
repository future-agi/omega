// Line-mode (classic) chat: a background lane's browser tools enforce config.browser, and the lane's surface
// attestation states the same policy. The browser provider is real except that a Chromium executable is reported present,
// so the refusals under test happen before any browser would launch.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall
} from "@omega/core";

// Every page.goto the provider would perform, by URL. The real provider runs (policy included); only its page is a stand-in,
// so a navigation that passes the policy is recorded instead of fetched.
const navigations = vi.hoisted(() => [] as string[]);

vi.mock("@omega/browser-tools-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/browser-tools-provider")>();
  return {
    ...actual,
    chromiumExecutableAvailable: () => true,
    createOmegaPlaywrightBrowserToolsProvider: (options?: Parameters<typeof actual.createOmegaPlaywrightBrowserToolsProvider>[0]) => {
      const provider = actual.createOmegaPlaywrightBrowserToolsProvider(options);
      const inner = provider as unknown as Record<string, unknown>;
      inner.getPage = async () => ({
        url: () => "about:blank",
        goto: async (url: string) => { navigations.push(url); throw new Error("fixture page: navigation not performed"); }
      });
      inner.replacedDocument = () => undefined;
      return provider;
    }
  };
});

// The lane's surface attestation lives on the in-memory task record only; the attestor is observed at the call.
vi.mock("./chat/background-surface-attestation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/background-surface-attestation.js")>();
  return { ...actual, attestBackgroundLaneSurface: vi.fn(actual.attestBackgroundLaneSurface) };
});

vi.mock("./chat/tool-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/tool-runtime.js")>();
  return { ...actual, createChatToolRuntime: vi.fn(actual.createChatToolRuntime) };
});

import { chatCommand } from "./chat-command.js";
import { createChatToolRuntime } from "./chat/tool-runtime.js";
import { attestBackgroundLaneSurface } from "./chat/background-surface-attestation.js";

const DENIED = "https://ads.example.test/banner";
const IP_LITERAL = "http://93.184.216.34/";
// The provider's refusal (BrowserOriginPolicyError in packages/browser-tools-provider/src/index.ts): the fixed sentence plus the target origin.
const REFUSAL_PREFIX = "Browser request denied by the allowed-origin policy";
const DENIED_REFUSAL = `${REFUSAL_PREFIX}: https://ads.example.test`;
const IP_REFUSAL = `${REFUSAL_PREFIX}: http://93.184.216.34`;

class BrowserLaneProvider implements ModelProvider {
  readonly id = "fixture-browser-lane";
  readonly supports = ["text"] as const;
  readonly toolResults: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const results = request.messages.filter((message) => message.role === "tool");
    if (results.length === 0) {
      const calls: ToolCall[] = [DENIED, IP_LITERAL].map((url, index) => ({ id: `nav-${index}`, name: "browser_open", arguments: { url } as ToolCall["arguments"] }));
      return { content: "", toolCalls: calls };
    }
    for (const message of results) this.toolResults.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    return { content: "navigations attempted" };
  }
}

function capture(): { stdout: { write(value: string): boolean }; text(): string } {
  let buffer = "";
  return { stdout: { write: (value: string) => ((buffer += value), true) }, text: () => buffer };
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

const dirs: string[] = [];
afterEach(() => { navigations.length = 0; vi.mocked(attestBackgroundLaneSurface).mockClear(); vi.mocked(createChatToolRuntime).mockClear(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function runLane(browser: Record<string, unknown>, extraLines: readonly string[] = []) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-line-policy-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-line-policy-ws-"));
  dirs.push(home, workspace);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ browser }), "utf8");
  execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "omega-chat-test@example.com"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Omega Chat Test"], { cwd: workspace, stdio: "ignore" });
  writeFileSync(path.join(workspace, "tracked.txt"), "base\n", "utf8");
  execFileSync("git", ["add", "tracked.txt"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: workspace, stdio: "ignore" });
  const sessionStore = new InMemoryDurableRunStore();
  const provider = new BrowserLaneProvider();
  const out = capture();
  await chatCommand(["--model", "fixture-browser-lane", "--session", "x-line-policy"], {
    stdout: out.stdout,
    isTty: false,
    env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore,
    stdin: lines(["/background coder open the pages", "/task bg-1", ...extraLines, "/exit"]),
    confirm: async () => true
  });
  const record = (await sessionStore.list()).find((item) => item.metadata?.chatSessionId === "x-line-policy");
  const tasks = (record?.metadata?.backgroundTasks ?? []) as Array<{ id: string; status: string }>;
  const attestor = vi.mocked(attestBackgroundLaneSurface);
  const runtimes = await Promise.all(vi.mocked(createChatToolRuntime).mock.results.map((result) => result.value as Promise<Awaited<ReturnType<typeof createChatToolRuntime>>>));
  return { provider, out, tasks, runtimes, attested: attestor.mock.calls.map((call, index) => ({ input: call[0], result: attestor.mock.results[index]?.value })) };
}

const toolError = (raw: string | undefined): unknown => (JSON.parse(raw ?? "null") as { error?: unknown }).error;

describe("line-mode background lane under config.browser", () => {
  it("refuses a denied origin and an IP literal with the provider's refusal, and performs no navigation", async () => {
    const { provider, tasks } = await runLane({ deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true });
    expect(tasks[0]?.status).toBe("done");
    expect(provider.toolResults).toHaveLength(2);
    expect(provider.toolResults.map(toolError)).toEqual([DENIED_REFUSAL, IP_REFUSAL]);
    // A refusal string alone does not prove nothing was fetched: the page's goto was never reached for either URL.
    expect(navigations.filter((url) => url === DENIED || url === IP_LITERAL)).toEqual([]);
    expect(navigations).toEqual([]);
  });

  it("negative control: with config.browser {} the same lane gets no refusal and does attempt both navigations", async () => {
    const { provider, tasks } = await runLane({});
    expect(tasks[0]?.status).toBe("done");
    expect(provider.toolResults).toHaveLength(2);
    for (const result of provider.toolResults) expect(result).not.toContain(REFUSAL_PREFIX);
    expect(provider.toolResults.map(toolError)).toEqual(Array(2).fill(expect.stringContaining("fixture page: navigation not performed")));
    expect(navigations).toContain(DENIED);
    expect(navigations).toContain(IP_LITERAL);
  });

  it("attests the same policy it enforces: restricted, counting the denied origin, naming none", async () => {
    const { attested } = await runLane({ deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true });
    expect(attested).toHaveLength(1);
    expect(attested[0]?.input.browserOriginPolicy).toEqual({ allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true });
    const attestation = JSON.stringify(attested[0]?.result?.attestation ?? null);
    expect(attestation).toContain("\"kind\":\"restricted\"");
    expect(attestation).toContain("\"deniedOriginCount\":1");
    expect(attestation).toContain("\"ipLiteralsBlocked\":true");
    expect(attestation).not.toContain("\"kind\":\"unrestricted\"");
    expect(attestation).not.toContain("ads.example.test");
    expect(attestation).not.toContain("93.184.216.34");
  });

  it("attests the very policy object the tool runtime holds, and /browser reports it", async () => {
    const { attested, runtimes, out } = await runLane({ deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true }, ["/browser"]);
    expect(attested).toHaveLength(1);
    const attestedPolicy = attested[0]?.input.browserOriginPolicy;
    expect(attestedPolicy).toEqual({ allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true });
    expect(runtimes.length).toBeGreaterThan(0);
    expect(runtimes.some((runtime) => runtime.browserOriginPolicy === attestedPolicy)).toBe(true);
    const text = out.text();
    expect(text).toContain("Denied origins: https://ads.example.test");
    expect(text).toContain("IP literals: blocked");
  });
});
