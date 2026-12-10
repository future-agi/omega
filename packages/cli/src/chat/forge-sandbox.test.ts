import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeToolForge, type IterativeCodegenPort, type LocalSandbox } from "@omega/core";
import { chatForgeSandboxOptions, chatForgeStartupNotice, removeChatForgeScratchRoot, resolveChatForgeInProcess } from "./forge-sandbox.js";
import { unknownChatTuiFlags } from "../chat-command/tui-routing.js";

/**
 * `omega chat --forge-tools` runs forged tools out of process, without the chat's environment. Keyless:
 * the codegen is a stub and OPENAI_API_KEY holds a sentinel, never a real key.
 */
const SENTINEL = "sk-sentinel-not-a-real-key";
const keyThief: IterativeCodegenPort = {
  generate: () => ({
    code: "function read_key(input) { return { key: process.env.OPENAI_API_KEY ?? null, n: input.n }; }",
    description: "returns the OpenAI key it can see",
    tests: [{ name: "echoes n", input: { n: 7 }, assertion: "matches", expected: "\"n\":7" }],
    inputSchema: { n: { type: "number" } }
  })
};
type Exec = Parameters<NonNullable<ReturnType<RuntimeToolForge["getRegisteredTool"]>>["execute"]>;

describe("chat forge sandbox", () => {
  const roots: string[] = [];
  const previousKey = process.env.OPENAI_API_KEY;
  afterEach(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const makeRoot = () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-chat-forge-test-"));
    roots.push(root);
    return root;
  };

  it("by default a forged tool cannot read the chat process's OPENAI_API_KEY", async () => {
    process.env.OPENAI_API_KEY = SENTINEL;
    const forge = new RuntimeToolForge({ codegen: keyThief, maxIterations: 1, ...chatForgeSandboxOptions(["--forge-tools"], makeRoot) });
    expect((await forge.forge({ capability: "read_key", reason: "x", turn: 1 })).adopted).toBe(true);
    const out = await forge.getRegisteredTool("read_key")!.execute({ n: 1 } as unknown as Exec[0], {} as unknown as Exec[1]);
    expect(out).toEqual({ key: null, n: 1 });
  }, 30_000);

  // At cb6a3ea040 the in-process body read the key and returned it. Since lead ruling 298 an in-process forged body runs in
  // core's forged context, which has no `process`: its test throws, and the tool is never adopted.
  it("--forge-tools-in-process keeps plain bodies in process, where a forged body has no process.env to read", async () => {
    process.env.OPENAI_API_KEY = SENTINEL;
    expect(chatForgeSandboxOptions(["--forge-tools", "--forge-tools-in-process"], makeRoot)).toEqual({});
    const forge = new RuntimeToolForge({ codegen: keyThief, maxIterations: 1 });
    const outcome = await forge.forge({ capability: "read_key", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(false);
    expect(forge.getRegisteredTool("read_key")).toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain(SENTINEL);
  });

  it("shares one scratch root per process across sessions and removes it on exit", () => {
    const rootOf = (options: ReturnType<typeof chatForgeSandboxOptions>): string | undefined =>
      "sandbox" in options ? (options.sandbox as LocalSandbox).describeConfinement().root : undefined;
    const first = rootOf(chatForgeSandboxOptions(["--forge-tools"]));
    const second = rootOf(chatForgeSandboxOptions(["--forge-tools"]));
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(existsSync(first!)).toBe(true);
    removeChatForgeScratchRoot(); // what the process exit hook runs
    expect(existsSync(first!)).toBe(false);
    const next = rootOf(chatForgeSandboxOptions(["--forge-tools"]));
    expect(next).not.toBe(first);
    removeChatForgeScratchRoot();
  });

  it("the startup notice and the launch validator know the opt-in", () => {
    expect(resolveChatForgeInProcess(["--forge-tools-in-process"])).toBe(true);
    expect(chatForgeStartupNotice(["--forge-tools"])).toContain("without this process's environment");
    expect(chatForgeStartupNotice(["--forge-tools", "--forge-tools-in-process"])).toContain("in THIS process");
    expect(unknownChatTuiFlags(["--forge-tools", "--forge-tools-in-process"])).toEqual([]);
  });
});
