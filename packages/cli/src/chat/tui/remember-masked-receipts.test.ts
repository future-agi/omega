import { readFileSync } from "node:fs";
import { createElement } from "react";
import * as ts from "typescript";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createForgottenText } from "../forgotten-text.js";
import { rememberVerifiedUserFact } from "../memory-operator.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { STORY_STATUS, submitSlashLine } from "./stories/story-helpers.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);
const SCOPE = { projectId: "fixture-project", sessionId: "fixture-session", agentId: "fixture-chat" };
const FACT = "My contact email is person@example.org";
const STORED = "My contact email is [REDACTED:pii.email]";

// Run the actual production method with its real shared helper and a memory-only store. Avoid
// booting the unrelated provider/MCP/process infrastructure, and fail if its source moves or duplicates.
// `memory` is the memory for the person's own commands; `guarded` is the one a turn saves in by itself.
function controllerRemember(memory: InMemoryMemoryStore, guarded = new InMemoryMemoryStore()): (fact: string) => ReturnType<typeof rememberVerifiedUserFact> {
  const source = ts.createSourceFile("live-controller.ts", readFileSync(new URL("./live-controller.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const methods: ts.MethodDeclaration[] = [];
  function visit(node: ts.Node): void {
    if (ts.isMethodDeclaration(node) && node.name.getText(source) === "rememberUserFact") methods.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(methods).toHaveLength(1);
  const code = ts.transpileModule(`const host = { ${methods[0]!.getText(source)} };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText;
  return new Function("forgotten", "memoryOfPerson", "memoryStore", "rememberVerifiedUserFact", "workspaceId", "currentSessionId", "CHAT_AGENT_ID", "userId",
    `let lastRecallSig = "before"; ${code}\nreturn host.rememberUserFact;`)(
    createForgottenText(), memory, guarded, rememberVerifiedUserFact, SCOPE.projectId, () => SCOPE.sessionId, SCOPE.agentId, undefined
  ) as (fact: string) => ReturnType<typeof rememberVerifiedUserFact>;
}

describe("MEMORY-001 TUI remember receipt", () => {
  it("the live controller forwards the retained fact and masking metadata", async () => {
    const memory = new InMemoryMemoryStore();
    const guarded = new InMemoryMemoryStore();
    const result = await controllerRemember(memory, guarded)(FACT);
    expect(result).toMatchObject({
      ok: true, content: STORED,
      masked: { fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("redactPii: false") }
    });
    expect((await memory.list())[0]?.content).toBe(STORED);
    // The person typed this one, so it goes past the memory that holds back what was just forgotten.
    expect(await guarded.list()).toEqual([]);
  });

  it("ChatApp tells the operator what was masked instead of claiming the original email was retained", async () => {
    const memory = new InMemoryMemoryStore();
    const controller = {
      ...createMockTuiController({ schedule: (fn) => { fn(); } }),
      rememberUserFact: controllerRemember(memory)
    };
    const { lastFrame, stdin } = render(createElement(ChatApp, { controller, initialStatus: STORY_STATUS, columns: 140 }));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, `/remember ${FACT}`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("memory: masked pii.email"));
    expect(lastFrame() ?? "").toContain(STORED);
    expect(lastFrame() ?? "").toContain("redactPii");
    // The composer may echo the original request; it must not be the success receipt's content.
    expect(lastFrame() ?? "").not.toContain(`remembered: “${FACT}”`);
  });
});
