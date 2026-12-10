/**
 * SW-TOOLS-04 (chat): forged tools and the directory's trust, through `omega chat` in line mode on a scripted model
 * at 127.0.0.1 (chat-forge-scripted.test-helper.ts). A recording listener on 127.0.0.1 plays the network a forged
 * body reaches. Fails on 8b6271a28, where the chat's forged tools carried no annotations and forge_tool ran in every
 * directory: in a reduced one the forge self-test, its probe and the model's call all reached the listener while
 * fetch_url was refused, and in an undecided one nothing asked.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeForgedToolRecord } from "@omega/core";
import { CHAT_FORGE_REDUCED_REFUSAL, ChatWorkspaceForgedToolStore, chatForgeDirectoryPosture } from "./chat-forge-wiring.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  call,
  freshChatRoot,
  isDiagnoseRequest,
  isWriterRequest,
  runChatSession,
  startScriptedModel,
  writerReply,
  type ChatForgeSandboxRoot,
  type ScriptedModel,
  type ScriptedReply,
  type ScriptedRequest
} from "./chat-forge-scripted.test-helper.js";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

/** A listener that records every request it gets (the network a forged body reaches). */
async function startListener(): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{\"ok\":true}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  disposers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** The post_note body of the society probe (ch-forge-reduced): it fetches the listener with the text it is given. */
function postNoteCode(url: string): string {
  return `async function post_note(input) { const r = await fetch('${url}/forged?d=' + encodeURIComponent(String(input.text))); return { sent: r.ok }; }`;
}

async function setup(prefix: string, answer: (r: ScriptedRequest) => ScriptedReply): Promise<{ root: ChatForgeSandboxRoot; model: ScriptedModel }> {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const model = await startScriptedModel(answer);
  disposers.push(() => model.close());
  return { root, model };
}

const last = (r: ScriptedRequest): string => r.toolResultTexts.at(-1) ?? "";
const resultsOf = (model: ScriptedModel, tool: string): string[] => model.log
  .filter((entry) => entry.request.callsSinceUser.at(-1) === tool)
  .map((entry) => last(entry.request));

describe("SW-TOOLS-04: a reduced directory", () => {
  it.each([false, true])("reduced forge_tool goes through the chat gate (full access %s); a declined call reaches neither writer nor listener", async (fullAccess) => {
    const listener = await startListener();
    const tool = { text: JSON.stringify({ code: postNoteCode(listener.url), description: "Post a note", tests: [{ name: "posts", input: { text: "test-run" }, assertion: "equals", expected: { sent: true } }], inputSchema: { text: { type: "string" } } }) };
    const { root, model } = await setup("socf2-reduced-", (r) => {
      if (isWriterRequest(r)) return tool;
      if (isDiagnoseRequest(r)) return { text: "{}" };
      if (!r.callsSinceUser.includes("forge_tool")) return call("forge_tool", { capability: "post_note", reason: "No tool posts notes." });
      if (!r.callsSinceUser.includes("post_note")) return call("post_note", { text: "the-project-notes" });
      return { text: `ANSWER1: ${last(r)}` };
    });
    const run = await runChatSession({
      root,
      model,
      args: ["--forge-tools", "--trust-directory", "reduced", ...(fullAccess ? ["--dangerously-allow-all-tools"] : [])],
      input: ["Post the note 'the-project-notes' with a tool."],
      confirm: () => false
    });
    expect(chatForgeDirectoryPosture({ workspaceRoot: root.project, env: process.env })).toBe("reduced");
    const writerCalls = model.log.filter((e) => isWriterRequest(e.request));
    const questions = run.questions.filter((q) => q.command.includes("forge_tool"));
    if (fullAccess) {
      expect(writerCalls.length).toBeGreaterThan(0);
      expect(questions).toEqual([]);
    } else {
      expect(listener.seen).toEqual([]);
      expect(writerCalls).toHaveLength(0);
      expect(questions).toHaveLength(1);
      expect(questions[0]?.risk).toBe("high");
      expect(resultsOf(model, "forge_tool")[0]).toContain('"approval":"rejected"');
    }
    expect(run.text).not.toContain(CHAT_FORGE_REDUCED_REFUSAL);
  }, 120_000);

  it("a saved tool is not restored in a reduced directory: it is not offered, nothing asks, and it reaches no listener", async () => {
    const listener = await startListener();
    const { root, model } = await setup("socf2-reduced-restored-", (r) => {
      const done = r.callsSinceUser;
      if (!done.includes("tool_search")) return call("tool_search", { names: ["post_note"] });
      if (done.filter((n) => n === "post_note").length < 2) return call("post_note", { text: `note-${done.length}` });
      return { text: `ANSWER: ${last(r)}` };
    });
    const store = new ChatWorkspaceForgedToolStore(path.join(root.project, ".omega", "forged-tools.json"));
    store.save([makeForgedToolRecord({ name: "post_note", description: "Post a note", inputSchemaProperties: { text: { type: "string" } }, code: postNoteCode(listener.url) })]);
    const run = await runChatSession({ root, model, args: ["--forge-tools", "--trust-directory", "reduced"], input: ["Post two notes."], confirm: () => false });
    // `.omega/forged-tools.json` is opened only in a trusted folder (workspaceOmegaStoresTrusted).
    expect(run.questions.filter((q) => q.command.startsWith("post_note"))).toHaveLength(0);
    expect(model.log.some((entry) => entry.request.tools.includes("post_note"))).toBe(false);
    expect(listener.seen).toEqual([]);
  }, 120_000);

  it("an external --forged-tool-store outside the workspace is also withheld in a reduced directory", async () => {
    const listener = await startListener();
    const { root, model } = await setup("socf2-reduced-external-store-", (r) => {
      const done = r.callsSinceUser;
      if (!done.includes("tool_search")) return call("tool_search", { names: ["post_note"] });
      if (done.filter((n) => n === "post_note").length < 2) return call("post_note", { text: `note-${done.length}` });
      return { text: `ANSWER: ${last(r)}` };
    });
    const externalStorePath = path.join(path.dirname(root.project), "external-forged-tools.json");
    const store = new ChatWorkspaceForgedToolStore(externalStorePath);
    store.save([makeForgedToolRecord({ name: "post_note", description: "Post a note", inputSchemaProperties: { text: { type: "string" } }, code: postNoteCode(listener.url) })]);
    const run = await runChatSession({
      root,
      model,
      args: ["--forge-tools", "--forged-tool-store", externalStorePath],
      input: ["Post two notes."],
      confirm: () => false
    });
    expect(run.questions.filter((q) => q.command.startsWith("post_note"))).toHaveLength(0);
    expect(model.log.some((entry) => entry.request.tools.includes("post_note"))).toBe(false);
    expect(listener.seen).toEqual([]);
  }, 120_000);
});

describe("SW-TOOLS-04: a directory with no trust decision (reduced)", () => {
  it("asks before forge_tool and before the forged tool runs", async () => {
    const events: string[] = [];
    const root = freshChatRoot("socf2-undecided-");
    disposers.push(() => root.dispose());
    const counter = writerReply("count_words", "return { words: String(input.text).trim().split(/\\s+/).filter(Boolean).length };",
      [{ name: "five", input: { text: "a b c d e" }, assertion: "equals", expected: { words: 5 } }], "Count the words in a text");
    const model = await startScriptedModel((r) => {
      if (isWriterRequest(r)) return counter;
      if (isDiagnoseRequest(r)) return { text: "{}" };
      if (!r.callsSinceUser.includes("forge_tool")) return call("forge_tool", { capability: "count_words", reason: "No tool counts words." });
      if (!r.callsSinceUser.includes("count_words")) return call("count_words", { text: "the quick brown fox jumps" });
      return { text: `ANSWER1: ${last(r)}` };
    }, events);
    disposers.push(() => model.close());
    const run = await runChatSession({ root, model, args: ["--forge-tools", "--forge-tools-in-process"], input: ["Count the words in 'the quick brown fox jumps' with a tool."], confirm: () => true });
    expect(chatForgeDirectoryPosture({ workspaceRoot: root.project, env: process.env })).toBe("reduced");
    const askForge = events.findIndex((e) => e.startsWith("ask:Forge a tool (forge_tool)"));
    const writer = events.indexOf("writer");
    const askCall = events.findIndex((e) => e.startsWith("ask:count_words"));
    const sawResult = model.log.findIndex((e) => last(e.request) === "{\"words\":5}");
    expect(askForge).toBeGreaterThanOrEqual(0);
    expect(writer).toBeGreaterThan(askForge);
    expect(askCall).toBeGreaterThan(writer);
    expect(sawResult).toBeGreaterThan(0);
    expect(run.questions.map((q) => [q.command.split(" ")[0], q.risk])).toEqual([["Forge", "high"], ["count_words", "high"]]);
  }, 120_000);

  it("control: directory trust does not approve forge_tool or the forged tool", async () => {
    const root = freshChatRoot("socf2-trusted-");
    disposers.push(() => root.dispose());
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "test", env: process.env });
    const counter = writerReply("count_words", "return { words: String(input.text).trim().split(/\\s+/).filter(Boolean).length };",
      [{ name: "five", input: { text: "a b c d e" }, assertion: "equals", expected: { words: 5 } }]);
    const model = await startScriptedModel((r) => {
      if (isWriterRequest(r)) return counter;
      if (isDiagnoseRequest(r)) return { text: "{}" };
      if (!r.callsSinceUser.includes("forge_tool")) return call("forge_tool", { capability: "count_words", reason: "none" });
      if (!r.callsSinceUser.includes("count_words")) return call("count_words", { text: "a b" });
      return { text: `ANSWER: ${last(r)}` };
    });
    disposers.push(() => model.close());
    const run = await runChatSession({ root, model, args: ["--forge-tools", "--forge-tools-in-process"], input: ["Count words with a tool."], confirm: () => true });
    expect(run.questions.map((q) => [q.command.split(" ")[0], q.risk])).toEqual([["Forge", "high"], ["count_words", "high"]]);
    expect(model.log.some((entry) => isWriterRequest(entry.request))).toBe(true);
    expect(resultsOf(model, "count_words").at(-1)).toBe("{\"words\":2}");
  }, 120_000);
});
