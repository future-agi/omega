import { EchoModelProvider, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentModelProviders,
  agentModels,
  backendFlagsToRepeat,
  badInputJsonText,
  blockedAgentText,
  blockedNodeText,
  missingWorkflowFileText,
  parseInputJson,
} from "./agent-model-providers.js";

const agent = (model: string) => ({ id: "a", name: "A", instructions: "Answer.", model });
const provider = (id: string): ModelProvider =>
  ({ id, generate: async () => ({ content: id }) }) as unknown as ModelProvider;
const echo = () => ({ id: "echo", provider: new EchoModelProvider() });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("agentModelProviders", () => {
  it("finds the agents of a workflow, also in a child workflow", () => {
    const child = { nodes: [{ id: "c", kind: "agent", config: { agent: agent("openai:b") } }] };
    expect([
      ...agentModels([
        {
          nodes: [
            { id: "n", kind: "agent", config: { agent: agent("echo") } },
            { id: "w", kind: "workflow", config: { workflow: child } },
          ],
        },
      ]),
    ]).toEqual(["echo", "openai:b"]);
  });

  it("runs a vendor:model agent with its own vendor when no provider is named, and names it", async () => {
    const infer = vi.fn((model: string) => (model === "openai:x" ? provider(model) : undefined));
    const found = await agentModelProviders({
      args: ["omega.eval.json"],
      files: [agent("openai:x")],
      create: echo,
      infer,
    });
    expect(found.id).toBe("openai:x");
    expect(found.registry.has("openai:x")).toBe(true);
  });

  it("keeps echo for an echo agent, and leaves a model without a key without a provider", async () => {
    const infer = vi.fn(() => undefined);
    const plain = await agentModelProviders({
      args: [],
      files: [agent("echo")],
      create: echo,
      infer,
    });
    expect(plain.id).toBe("echo");
    expect(infer).not.toHaveBeenCalled();
    const missing = await agentModelProviders({
      args: [],
      files: [agent("openai:x")],
      create: echo,
      infer,
    });
    expect(missing.id).toBe("echo");
    expect(missing.registry.has("openai:x")).toBe(false);
  });

  it("answers for the starter's echo agent with the provider --provider names, and for no other model", async () => {
    const args = ["--provider", "openai", "--model", "x"];
    const found = await agentModelProviders({
      args,
      files: [agent("echo"), agent("openai:other")],
      create: () => ({ id: "openai:x", provider: provider("openai:x") }),
      infer: () => provider("never"),
    });
    expect((await found.registry.get("echo").generate({} as never)).content).toBe("openai:x");
    expect(found.registry.has("openai:other")).toBe(false);
  });

  it("gives every agent the --backend model, and refuses when that vendor has no key instead of answering with echo", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test-not-a-key");
    const args = ["--backend", "openai", "--model", "gpt-x"];
    const found = await agentModelProviders({
      args,
      files: [agent("echo"), agent("anthropic:y")],
      backend: true,
      create: echo,
      infer: () => undefined,
    });
    expect(found.id).toBe("gpt-x");
    expect(found.registry.get("echo")).not.toBeInstanceOf(EchoModelProvider);
    expect(found.registry.has("anthropic:y")).toBe(true);
    await expect(
      agentModelProviders({
        args: ["--backend", "nosuchvendor"],
        files: [],
        backend: true,
        create: echo,
        infer: () => undefined,
      }),
    ).rejects.toThrow(/no backend "nosuchvendor" \(--backend\)/u);
  });
});

describe("blockedAgentText", () => {
  it("names the key and the flags for a model without a provider, without the advice for code", () => {
    const text = blockedAgentText(
      "Agent contract blocked:\n$.model: No provider is registered for model 'openai:gpt-5'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.",
    );
    expect(text).toBe(
      "Agent contract blocked:\n$.model: No provider is registered for model 'openai:gpt-5'.\nNext: set OPENAI_API_KEY and run again, or pass --provider openai --model gpt-5.",
    );
  });

  it("says where tools are declared once, and how to give a Docker sandbox an image", () => {
    const text = blockedAgentText(
      "Agent contract blocked:\n$.tools[0]: No tool is registered for 'a'.\n$.tools[1]: No tool is registered for 'b'.\n$.sandbox.image: Docker sandbox mode requires an image.",
    );
    expect(text.match(/^Next: /gmu)).toHaveLength(2);
    expect(text).toContain("omega.capabilities.json");
    expect(text).toContain('"image": "node:22-bookworm"');
  });

  it("leaves other messages alone", () => {
    expect(blockedAgentText("spec file not found: a")).toBe("spec file not found: a");
  });
});

describe("the command line around a workflow", () => {
  it("repeats --backend and --model in the command that goes on with the run, and nothing a shell could read otherwise", () => {
    expect(backendFlagsToRepeat(["w.json", "--backend", "openai", "--model", "gpt-x"])).toBe(
      " --backend openai --model gpt-x",
    );
    expect(backendFlagsToRepeat(["w.json", "--backend", "openai", "--model", "a b;c"])).toBe(
      " --backend openai",
    );
    expect(backendFlagsToRepeat(["w.json"])).toBe("");
    expect(backendFlagsToRepeat(["--provider", "openai", "--backend", "openai"])).toBe("");
  });

  it("names a missing file and the next command", () => {
    expect(missingWorkflowFileText("run", "workflow", "a.json", true)).toBe(
      "omega workflow run: cannot read the workflow a.json: no such file. This folder has omega.workflow.json: omega workflow run omega.workflow.json",
    );
    expect(missingWorkflowFileText("run", "workflow", "a.json", false)).toContain(
      "`omega init` writes one",
    );
  });

  it("says why Windows spoils --input-json and how to write it there", () => {
    const text = badInputJsonText(new SyntaxError("Expected property name"), "win32");
    expect(text).toContain(String.raw`--input-json "{\"key\":\"value\"}" in cmd`);
    expect(text).toContain(String.raw`--input-json '{\"key\":\"value\"}' in Windows PowerShell`);
    expect(badInputJsonText(new SyntaxError("x"), "linux")).toContain(
      `--input-json '{"key":"value"}'`,
    );
    expect(parseInputJson('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseInputJson("{a:1}")).toThrow(/^--input-json is not valid JSON/u);
  });

  it("puts a blocked workflow step on one line", () => {
    expect(
      blockedNodeText(
        "Agent contract blocked:\n$.sandbox.image: Docker sandbox mode requires an image.",
      ),
    ).not.toContain("\n");
    expect(blockedNodeText("other\nerror")).toBe("other\nerror");
  });
});
