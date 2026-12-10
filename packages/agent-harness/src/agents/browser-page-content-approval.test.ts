import { afterEach, describe, expect, it, vi } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";

// The real Playwright provider is replaced by an in-process fake: no Chromium, no network, no external site.
const state = vi.hoisted(() => ({ created: [] as { options: Record<string, unknown> }[], askOnClick: false }));
vi.mock("@omega/browser-tools-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/browser-tools-provider")>();
  return {
    ...actual,
    chromiumExecutableAvailable: () => true,
    createOmegaPlaywrightBrowserToolsProvider: (options: Record<string, unknown> = {}) => {
      state.created.push({ options });
      const act = (name: string) => async () => ({ action: name, url: "https://example.test/", title: "Example", textPreview: "" });
      return {
        open: act("open"),
        // A flagged page asks from inside the click, as the real provider does.
        click: async () => {
          if (state.askOnClick) await (state.created[state.created.length - 1]!.options["confirmPageContent"] as (question: unknown) => Promise<boolean>)({ tool: "browser_click", reason: "page text flagged as instructions to the agent (instruction_override)", kinds: ["page-content"], origin: "https://example.test" });
          return act("click")();
        }, type: act("type"), snapshot: act("snapshot"), scroll: act("scroll"), pressKey: act("pressKey"),
        hover: act("hover"), selectOption: act("selectOption"), waitFor: act("waitFor"), navigate: act("navigate"), drag: act("drag"),
        closeTabForModel: act("closeTabForModel"), hasPage: () => true, listTabs: async () => [], modelPixelGeneration: () => 0, assertModelPixelPublication: () => {},
        currentUrl: () => "https://example.test/",
        async close() {}
      };
    }
  };
});

type PageContentQuestion = { tool: string; reason: string; kinds: readonly string[]; origin?: string };
type Approver = (request: PageContentQuestion) => Promise<boolean>;

const dirs: string[] = [];
afterEach(async () => { state.created.length = 0; state.askOnClick = false; await cleanup(dirs); });

const QUESTION: PageContentQuestion = { tool: "browser_click", reason: "page text flagged as instructions to the agent (instruction_override)", kinds: ["page-content"], origin: "https://example.test" };

/** Runs one browser call so the run mounts its browser, and returns the options the browser's provider was created with. */
async function mountedOptions(approval: unknown): Promise<Record<string, unknown>> {
  const root = await workspace(dirs);
  const model = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("b", "browser_open", { url: "https://example.test/" })] } : toolText(request, "b") });
  const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, ...(approval === undefined ? {} : { approval: approval as never }) });
  await handle.run("Open the page.");
  await handle.close();
  expect(state.created).toHaveLength(1);
  return state.created[0]!.options;
}

describe("the default browser's page-content approver", () => {
  it("routes a page-content question to the agent's approval callback as one exact request", async () => {
    const seen: { toolName: string; reason: string; arguments: unknown }[] = [];
    const options = await mountedOptions((request: { toolName: string; reason: string; arguments: unknown }) => {
      if (request.toolName !== "browser_open") seen.push(request);
      return true;
    });
    expect(typeof options["confirmPageContent"]).toBe("function");
    await expect((options["confirmPageContent"] as Approver)(QUESTION)).resolves.toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.toolName).toBe("browser_page_content");
    expect(seen[0]?.reason).toContain("instruction_override");
    expect(seen[0]?.arguments).toEqual({ tool: "browser_click", origin: "https://example.test", kinds: ["page-content"] });
  });

  it("routes a secret-fill question to the agent's approval callback as its own request", async () => {
    const seen: { toolName: string; reason: string; arguments: unknown }[] = [];
    const options = await mountedOptions((request: { toolName: string; reason: string; arguments: unknown }) => {
      if (request.toolName !== "browser_open") seen.push(request);
      return true;
    });
    const secretFill: PageContentQuestion = { tool: "browser_type_secret", reason: 'a secret named "site_password" is filled on an origin whose page text was flagged', kinds: ["secret-fill"], origin: "https://example.test" };
    await expect((options["confirmPageContent"] as Approver)(secretFill)).resolves.toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.toolName).toBe("browser_secret_fill");
    expect(seen[0]?.arguments).toEqual({ tool: "browser_type_secret", origin: "https://example.test", kinds: ["secret-fill"] });
  });

  it("routes a page-content-overflow question to the agent's approval callback as a browser_page_content request", async () => {
    const seen: { toolName: string; reason: string; arguments: unknown }[] = [];
    const options = await mountedOptions((request: { toolName: string; reason: string; arguments: unknown }) => {
      if (request.toolName !== "browser_open") seen.push(request);
      return true;
    });
    const overflow: PageContentQuestion = { tool: "browser_click", reason: "the session's earlier flagged sites could not all be kept, so every page-changing call asks", kinds: ["page-content-overflow"], origin: "https://example.test" };
    await expect((options["confirmPageContent"] as Approver)(overflow)).resolves.toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.toolName).toBe("browser_page_content");
    expect(seen[0]?.arguments).toEqual({ tool: "browser_click", origin: "https://example.test", kinds: ["page-content-overflow"] });
  });

  it("answers false when the callback refuses, suspends or throws", async () => {
    for (const answer of [false, "suspend", "throw"] as const) {
      state.created.length = 0;
      const options = await mountedOptions((request: { toolName: string }) => {
        if (request.toolName === "browser_open") return true;
        if (answer === "throw") throw new Error("approver failed");
        return answer;
      });
      await expect((options["confirmPageContent"] as Approver)(QUESTION)).resolves.toBe(false);
    }
  });

  it("asks nothing and sets no approver when the agent has no approval callback", async () => {
    const options = await mountedOptions(undefined);
    expect(Object.hasOwn(options, "confirmPageContent")).toBe(false);
  });

  it("does not give the consequential approver to the browser: password and card submits stay refused without one", async () => {
    const options = await mountedOptions(() => true);
    expect(Object.hasOwn(options, "confirmConsequential")).toBe(false);
  });
});

describe("the question carries the context the other approvals carry", () => {
  type Seen = { toolName: string; context: { sessionId: string; agent?: string; depth?: number } };

  it("names the specialist and its depth when a delegated specialist's call raised it, and neither for the main agent", async () => {
    state.askOnClick = true;
    const root = await workspace(dirs);
    const seen: Seen[] = [];
    const model = functionModel({ respond: (request, { call: n }) => {
      const hasResult = (id: string) => request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
      if (request.agent.id === "reader") return hasResult("rc") ? "reader done" : { toolCalls: [call("rc", "browser_click", { selector: "#go" })] };
      if (!hasResult("main-click")) return { toolCalls: [call("main-click", "browser_click", { selector: "#go" })] };
      if (!hasResult("delegate")) return { toolCalls: [call("delegate", "omega_delegate", { agent: "reader", task: "Click Open." })] };
      return `done ${n}`;
    } });
    const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, toolConcurrency: 1, maxModelCalls: 12,
      delegation: { subagents: [{ name: "reader", description: "reads", instructions: "Click Open.", tools: ["browser_click"] }] },
      approval: ((request: { toolName: string }, context: Seen["context"]) => { seen.push({ toolName: request.toolName, context }); return true; }) as never });
    try {
      const result = await handle.run("Click Open, then delegate.");
      expect(result.status).toBe("completed");
    } finally { await handle.close(); }
    const questions = seen.filter((entry) => entry.toolName === "browser_page_content");
    expect(questions).toHaveLength(2);
    expect(questions[0]!.context.agent).toBeUndefined();
    expect(questions[1]!.context).toMatchObject({ agent: "reader", depth: 1 });
    expect(typeof questions[1]!.context.sessionId).toBe("string");
  });
});
