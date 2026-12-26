import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "../chat/tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "../chat/tui/types.js";
import { runDoctorCommand } from "../doctor/doctor-command.js";
import { maybeShowChatUpdateNotice, showChatStoppedUpdates } from "./update-notice.js";
// A setting that is wrong makes a chat load this; from source the first load alone takes seconds.
import "../update/update-command.js";

const quiet: ModelProvider = {
  id: "fixture-stopped-updates",
  supports: ["text"],
  generate: () => Promise.reject(new Error("no model turn was expected")),
};

describe("a release setting that stops the updates of a copy from install.sh", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let printed: string;
  const entry = process.argv[1]!;
  const terminals = [process.stdin, process.stdout].map(
    (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
  );
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-stopped-updates-")));
    const cli = path.join(root, "omega", "node_modules", "@omega", "cli");
    mkdirSync(cli, { recursive: true });
    const manifest = { name: "@omega/cli", version: "0.1.0", type: "module" };
    writeFileSync(path.join(cli, "package.json"), JSON.stringify(manifest));
    writeFileSync(path.join(cli, "omega.mjs"), "");
    process.argv[1] = path.join(cli, "omega.mjs");
    for (const [stream] of terminals)
      Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    env = { OMEGA_HOME: path.join(root, "settings"), PATH: "" };
    mkdirSync(env.OMEGA_HOME!);
    printed = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      printed += String(chunk);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.argv[1] = entry;
    for (const [stream, had] of terminals) {
      if (had === undefined) Reflect.deleteProperty(stream, "isTTY");
      else Object.defineProperty(stream, "isTTY", had);
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** The messages of a full-screen chat that starts and ends at once. */
  const fullScreenMessages = async (): Promise<string[]> => {
    const messages: TuiMessage[] = [];
    const ignore = (): void => {};
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onTool: ignore,
      onThinking: ignore,
      onStatus: ignore,
      onApproval: ignore,
      onModelOptions: ignore,
      onExit: ignore,
    };
    const controller = createLiveTuiController({
      io: { provider: quiet, memory: new InMemoryMemoryStore(), workspace: root, env },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: root,
    });
    try {
      await controller.start(handlers);
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    return messages.map((message) => message.text);
  };

  /** What a line chat that ends at once prints. */
  const lineChat = async (): Promise<string> => {
    printed = "";
    const stdin = (async function* (): AsyncIterable<string> {
      yield "/exit";
    })();
    const io = { provider: quiet, memory: new InMemoryMemoryStore(), workspace: root, env };
    const args = ["--model", "fixture", "--no-society-auto", "--no-tui"];
    await chatCommand(args, { ...io, stdin, isTty: false });
    return printed;
  };

  it.each([
    ["a config that is not JSON", '{"chat":{},}', {}, "is not valid JSON (line 1 column 12)"],
    [
      "an address with a typo",
      '{"releaseBaseUrl":"htps://r.example"}',
      {},
      'is "htps://r.example", which is not an http:// or https:// address',
    ],
    [
      "a channel that cannot be one, with telemetry off",
      '{"telemetry":false,"releaseChannel":"be ta"}',
      { OMEGA_RELEASE_BASE_URL: "https://r.example" },
      'is "be ta", which is not a channel name such as "stable"',
    ],
  ])(
    "is named with its file and the command that checks it, in both kinds of chat and in doctor: %s",
    async (_label, config, set, mistake) => {
      Object.assign(env, { OMEGA_AUTO_UPDATE: "1", ...set });
      const file = path.join(env.OMEGA_HOME!, "config.json");
      writeFileSync(file, config);

      await showChatStoppedUpdates([], { env });
      const line = printed.trimEnd();
      expect(line).toMatch(
        /^omega updates have stopped: .*\. Correct that, then check with: omega update --check$/u,
      );
      expect(line).toContain(file);
      expect(line).toContain(mistake);
      expect((await lineChat()).split("\n")).toContain(line);
      expect((await fullScreenMessages()).filter((text) => text.includes("updates have"))).toEqual([
        line,
      ]);

      let report = "";
      const write = (value: string): boolean => {
        report += value;
        return true;
      };
      await runDoctorCommand([], { env, stdout: { write }, workspace: root });
      const row = report.split("\n").find((text) => text.includes("update server")) ?? "";
      for (const part of [file, mistake, "correct that, then run omega update --check"])
        expect(row).toContain(part);
    },
    60_000,
  );

  it("says nothing with settings that can be used, in JSON output, and in the notice behind a repaint", async () => {
    const file = path.join(env.OMEGA_HOME!, "config.json");
    writeFileSync(file, '{"releaseBaseUrl":"https://r.example"}');
    await showChatStoppedUpdates([], { env });
    writeFileSync(file, "{");
    await showChatStoppedUpdates(["--json"], { env });
    writeFileSync(
      path.join(env.OMEGA_HOME!, "update-check.json"),
      JSON.stringify({ lastCheck: Date.now() }),
    );
    // The full-screen chat starts this one after its first frame, so text here would be painted over.
    await maybeShowChatUpdateNotice([], { env, workspace: root });
    expect(printed).toBe("");
  });
});
