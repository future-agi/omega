/**
 * What the model reads of the approval mode in line mode. The prompt was composed once, at the start: `/mode` changed
 * the gate and not the prompt, and `/model` composed one that said nothing of the session, neither the mode nor the
 * working directory.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";

const MODEL = "claude-opus-4-8";
const homes: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of homes.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

interface Sent {
  readonly model: string;
  readonly system: string;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly { readonly name: string }[];
  readonly stream?: boolean;
}

const reply = (content: object): string =>
  [
    {
      type: "message_start",
      message: {
        id: "m1",
        type: "message",
        role: "assistant",
        content: [],
        model: "fixture",
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    ...("input" in content
      ? [
          {
            type: "content_block_start",
            index: 0,
            content_block: { ...content, input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(content.input) },
          },
        ]
      : [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        ]),
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "input" in content ? "tool_use" : "end_turn" },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");

/**
 * Runs `lines` in one chat, on `model` or on the default, which the provider then refuses. Returns the first request of each message "say <word>" or
 * "write <word>.txt", by word.
 */
async function chat(lines: readonly string[], model?: string, env: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-line-mode-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-line-mode-ws-"));
  homes.push(home, workspace);
  const asked = new Map<string, Sent>();
  let refused: string | undefined;
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Omit<Sent, "system"> & {
      readonly system?: unknown;
    };
    if (model === undefined) refused ??= body.model;
    if (body.model === refused)
      return Response.json(
        { type: "error", error: { type: "not_found_error", message: `model: ${refused}` } },
        { status: 404 },
      );
    const last = JSON.stringify(body.messages.at(-1)?.content);
    const [, verb, word] = /(say|write) (\w+)/u.exec(last) ?? [];
    const own = body.stream === true && (body.tools?.length ?? 0) > 2 && word !== undefined;
    const first = own && !asked.has(word);
    if (first) asked.set(word, { ...body, system: JSON.stringify(body.system) });
    if (body.stream !== true)
      return Response.json({
        id: "m1",
        type: "message",
        role: "assistant",
        model: "fixture",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    const call = {
      type: "tool_use",
      id: `write-${word}`,
      name: "file_write",
      input: { path: `${word}.txt`, content: "made" },
    };
    return new Response(reply(first && verb === "write" ? call : { type: "text" }), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const code = await chatCommand(
    [
      "--backend",
      "anthropic",
      ...(model === undefined ? [] : ["--model", model]),
      "--no-society-auto",
    ],
    {
      isTty: true,
      workspace,
      env: {
        OMEGA_HOME: home,
        HOME: home,
        PATH: process.env.PATH ?? "",
        ANTHROPIC_API_KEY: "fixture-key",
        OMEGA_MODELS_DEV_REFRESH: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
        ...env,
      } as NodeJS.ProcessEnv,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      stdout: { write: () => true } as never,
      stdin: (async function* () {
        for (const line of [...lines, "/exit"]) yield `${line}\n`;
      })() as never,
    },
  );
  expect(code).toBe(0);
  const request = (word: string): Sent => {
    const found = asked.get(word);
    if (found === undefined) throw new Error(`no request for ${word}`);
    return found;
  };
  return {
    request,
    refused,
    workspace,
    /** The mode the model reads last: a prompt that is kept is followed by the lines that changed. */
    mode: (word: string): string | undefined => {
      const { system, messages } = request(word);
      return [...(system + JSON.stringify(messages)).matchAll(/- Approval posture: ([\w-]+)/gu)].at(
        -1,
      )?.[1];
    },
  };
}

describe("line mode: the approval mode the model reads", () => {
  it("is the one of the last /mode, and the kept prompt stays the same", async () => {
    const { request, mode } = await chat(
      ["say one", "/mode plan", "say two", "say three", "/mode full-access", "say four"],
      MODEL,
    );
    expect(["one", "two", "three", "four"].map(mode)).toEqual([
      "default",
      "plan",
      "plan",
      "full-access",
    ]);
    for (const word of ["two", "three", "four"])
      expect(request(word).system).toBe(request("one").system);
  }, 90_000);

  it("is in the prompt after /model, with the working directory, and follows a later /mode", async () => {
    const { request, mode, workspace } = await chat(
      [
        "/mode plan",
        "say one",
        "/model claude-sonnet-5-5",
        "say two",
        "/mode auto-edit",
        "say three",
      ],
      MODEL,
    );
    expect(["one", "two", "three"].map(mode)).toEqual(["plan", "plan", "auto-edit"]);
    expect(request("two").model).toBe("claude-sonnet-5-5");
    expect(request("two").system).toContain(`- Working directory: ${workspace}`);
  }, 90_000);

  it("is in the prompt after the default model was refused, with the working directory", async () => {
    const { request, refused, mode, workspace } = await chat(["/mode plan", "say one", "say two"]);
    expect(refused).toBeDefined();
    expect(request("two").model).not.toBe(refused);
    expect(mode("two")).toBe("plan");
    expect(request("two").system).toContain(`- Working directory: ${workspace}`);
  }, 90_000);

  it("is the one of a permission profile", async () => {
    const { mode } = await chat(["say one", "/permission-profile use readonly", "say two"], MODEL);
    expect(["one", "two"].map(mode)).toEqual(["default", "plan"]);
  }, 90_000);

  it("a chat with the short prompt, which names no mode, sends the same one after /mode", async () => {
    const { request } = await chat(["say one", "say two", "/mode plan", "say three"], MODEL, {
      OMEGA_CHAT_TOOL_SURFACE: "lean",
    });
    // What memory recalls for a message comes after the composed part.
    const [composed = ""] = request("one").system.split("[ANCHOR:GOAL]");
    expect(composed).toContain("- Working directory: ");
    for (const word of ["two", "three"]) {
      expect(request(word).system.startsWith(composed)).toBe(true);
      expect(request(word).system).not.toContain("Approval posture");
    }
    expect(JSON.stringify(request("three").messages)).not.toContain("Approval posture");
  }, 90_000);

  it("a chat without /mode is told nothing about it after the first prompt", async () => {
    const { request } = await chat(["say one", "say two"], MODEL);
    expect(request("two").system).toBe(request("one").system);
    expect(JSON.stringify(request("two").messages)).not.toContain("Approval posture");
  }, 90_000);

  it("plan mode refuses a write before and after /model", async () => {
    const { workspace } = await chat(
      [
        "/mode full-access",
        "write first.txt",
        "/mode plan",
        "write second.txt",
        "/model claude-sonnet-5-5",
        "write third.txt",
      ],
      MODEL,
    );
    const made = ["first", "second", "third"].map((name) =>
      existsSync(path.join(workspace, `${name}.txt`)),
    );
    expect(made).toEqual([true, false, false]);
  }, 90_000);
});
