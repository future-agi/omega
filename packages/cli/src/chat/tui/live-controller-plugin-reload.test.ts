/** `/plugins` in a running full-screen chat: a plugin's tools come and go with it, for the model too, without a restart. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  LocalSandbox,
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  type McpClient,
  type ModelProvider,
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { pluginCommand } from "../../plugin-command.js";
import { createLiveTuiController } from "./live-controller.js";
import { tuiSlashQuestionOf } from "../slash-question-channel.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

let home: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (controller?.shutdown) await controller.shutdown();
  else controller?.stop();
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
}, 30_000);

/** A chat with one installed plugin, whose server the test's own client answers for. */
async function open(...flags: readonly string[]) {
  home = mkdtempSync(path.join(tmpdir(), "omega-live-plugin-reload-"));
  const env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
  const plugin = path.join(home, "notes-plugin");
  mkdirSync(plugin);
  writeFileSync(path.join(plugin, "server.mjs"), "// answered by the test's own client\n");
  writeFileSync(
    path.join(plugin, "omega.plugin.json"),
    JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "acme.notes",
      name: "Notes",
      version: "1.0.0",
      description: "Keeps notes.",
      engines: { omega: "*" },
      contributes: { mcpServers: [{ name: "notes", command: "node", args: ["./server.mjs"] }] },
    }),
  );
  const io = { env, cwd: home, isTty: true, stdout: () => undefined };
  expect(await pluginCommand(["add", plugin, "--yes", ...flags], io)).toBe(0);
  const started: string[] = [];
  const closed: string[] = [];
  const offered: string[][] = [];
  const provider: ModelProvider = {
    id: "synthetic",
    supports: ["text"],
    generate: async (request) => {
      offered.push((request.tools ?? []).map(({ name }) => name));
      return { content: "done" };
    },
  };
  const messages: string[] = [];
  const handlers = Object.assign(
    Object.fromEntries(
      [
        "onStreamDelta",
        "onStreamEnd",
        "onTool",
        "onThinking",
        "onStatus",
        "onApproval",
        "onModelOptions",
        "onSocietyTree",
        "onExit",
      ].map((name) => [name, () => {}]),
    ),
    { onMessage: (message: { readonly text: string }) => void messages.push(message.text) },
  ) as unknown as TuiEventHandlers;
  controller = createLiveTuiController({
    args: ["--model", "synthetic", "--no-society-auto", "--trust-directory", "trusted"],
    workspaceRoot: home,
    io: {
      env,
      provider,
      memory: new InMemoryMemoryStore(),
      workspace: home,
      mcpClientFactory: (server) => {
        started.push(server.name);
        let isOpen = true; // a chat may close a client twice
        return {
          listTools: async () => [
            {
              name: "add_note",
              description: "add a note",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
          close: async () => {
            if (isOpen) closed.push(server.name);
            isOpen = false;
          },
        } as unknown as McpClient;
      },
    },
  });
  await controller.start(handlers);
  const say = async (line: string, answer: string): Promise<string> => {
    const before = messages.length;
    controller!.dispatchSlash!(line);
    await vi.waitFor(() => expect(messages.slice(before).join("\n")).toContain(answer), {
      timeout: 15_000,
    });
    return messages.slice(before).join("\n");
  };
  const loaded = async (): Promise<number> => {
    const text = await say("/plugins --json", '"installed"');
    const line = text.split("\n").find((one) => one.includes('"installed"'))!;
    return (JSON.parse(line) as { plugins: { installed: { loaded: { tools: number } }[] } }).plugins
      .installed[0]!.loaded.tools;
  };
  const isOffered = async (): Promise<boolean> => {
    const before = offered.length;
    controller!.submit("hello");
    await vi.waitFor(() => expect(offered.length).toBeGreaterThan(before), { timeout: 15_000 });
    return offered.at(-1)!.some((name) => name.includes("add_note"));
  };

  return { say, loaded, isOffered, started, closed, questions: tuiSlashQuestionOf(controller)! };
}

it("takes a plugin's tools away and brings them back in the same chat", async () => {
  const { say, loaded, isOffered, started, closed } = await open("--unconfined");
  expect(await loaded()).toBe(1);
  const atStart = await isOffered();
  await say("/plugins disable acme.notes", "Turned off acme.notes.");
  expect(await loaded()).toBe(0);
  expect(await isOffered()).toBe(false);
  expect(closed, "its server ends with it").toEqual(["acme.notes.notes"]);
  expect(await say("/plugins enable acme.notes", "Turned on acme.notes.")).toContain(
    "1 tool of theirs, ready to use",
  );
  expect(await loaded()).toBe(1);
  expect(await isOffered()).toBe(atStart);
  expect(started).toEqual(["acme.notes.notes", "acme.notes.notes"]);
  await say("/reload-plugins", "1 tool of theirs, ready to use");
  expect(closed, "the server before the reload").toHaveLength(2);
  expect(await loaded()).toBe(1);
  expect(await say("/reload-skills", "Skills read again")).toContain("from your next message on");
  await controller!.shutdown!();
  expect(closed.length, "none is left when the chat ends").toBe(started.length);
}, 90_000);

it("asks before a plugin that is turned on in the chat runs without limits, and a no leaves it out", async () => {
  // This computer cannot hold the server, whatever it can do otherwise.
  vi.spyOn(LocalSandbox.prototype, "spawn").mockRejectedValue(new Error("no sandbox here"));
  const { say, loaded, started, questions } = await open("--disabled");
  expect(started).toEqual([]);
  const turnedOn = say("/plugins enable acme.notes", "Turned on acme.notes.");
  await vi.waitFor(() => expect(questions.pending()?.prompt ?? "").toContain("without limits"), {
    timeout: 15_000,
  });
  expect(questions.answer("n", questions.pending()!.id)).toBe(true);
  expect(await turnedOn).toContain("Not every server of a plugin started: acme.notes.notes");
  expect(started).toEqual([]);
  expect(await loaded()).toBe(0);
}, 90_000);
