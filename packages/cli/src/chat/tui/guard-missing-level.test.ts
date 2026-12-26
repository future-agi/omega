/** A check of the project that has changed is left out. Until the person has answered, a change asks, also in full access. With nobody there it runs as it is. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../../chat-command.js";
import { trustFolderAsItIs } from "../trusted-folder.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Writes one file and says that it is done. */
const writer: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async (request: ModelRequest): Promise<ModelResponse> =>
    request.messages.some(({ role }) => role === "tool") || request.agent.id.includes("verifier")
      ? { content: "VERDICT: CORRECT\n{}" }
      : {
          content: "",
          toolCalls: [
            { id: "one", name: "file_write", arguments: { path: "made.txt", content: "x\n" } },
          ],
        },
};
const FULL_ACCESS = ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0"];

let root: string;
let workspaceRoot: string;
let env: NodeJS.ProcessEnv;
let controller: ChatTuiController | undefined;
const check = (text: string): void => writeFileSync(path.join(workspaceRoot, "check.cjs"), text);
/** Whether the check ran before the step. */
const looked = (): boolean => existsSync(path.join(workspaceRoot, "looked"));
const made = (): boolean => existsSync(path.join(workspaceRoot, "made.txt"));
const LOOKS = 'require("node:fs").writeFileSync("looked", "")';

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-guard-missing-")));
  workspaceRoot = path.join(root, "shop");
  mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
  writeFileSync(
    path.join(workspaceRoot, ".omega", "hooks.json"),
    JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "file_write", command: [process.execPath, "check.cjs"] }] },
    }),
  );
  check(LOOKS);
  vi.stubEnv("HOME", root);
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_CHAT_VERIFY", "0");
  env = process.env;
  trustFolderAsItIs({ workspaceRoot, env });
});
afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** The line chat with nobody at it. */
async function inLines(): Promise<string> {
  let said = "";
  const write = (text: string | Uint8Array): boolean => {
    said += text.toString();
    return true;
  };
  vi.spyOn(process.stderr, "write").mockImplementation(write);
  await chatCommand(["-p", "make the file", ...FULL_ACCESS], {
    stdout: { write },
    isTty: false,
    provider: writer,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    workspace: workspaceRoot,
    env,
  });
  return said;
}

/** The full screen; how many questions came, and what stood at the bottom. */
async function onScreen(): Promise<{
  readonly asked: number;
  readonly status: Partial<TuiStatus>;
}> {
  let asked = 0;
  let settled = false;
  let status: Partial<TuiStatus> = {};
  const nothing = (): void => {};
  const handlers: TuiEventHandlers = {
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (now: Partial<TuiStatus>) => {
      status = { ...status, ...now };
      settled ||= now.settledTurn === true;
    },
    onApproval: () => {
      asked += 1;
    },
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  controller = createLiveTuiController({
    io: {
      provider: writer,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: workspaceRoot,
      env,
    },
    args: [...FULL_ACCESS, "--no-society-auto"],
    workspaceRoot,
  });
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  controller.submit("make the file");
  await vi.waitFor(() => expect(settled || asked > 0).toBe(true), { timeout: 40_000 });
  return { asked, status };
}

describe("in full access", () => {
  it("the check that the person knows runs, and nothing asks", { timeout: 60_000 }, async () => {
    await inLines();
    expect([looked(), made()]).toEqual([true, true]);
    rmSync(path.join(workspaceRoot, "looked"));
    rmSync(path.join(workspaceRoot, "made.txt"));
    const { asked, status } = await onScreen();
    expect([asked, looked(), made()]).toEqual([0, true, true]);
    expect(status).toMatchObject({ mode: "full-access", checkMissing: false });
  });

  it("with nobody there the check runs as it is now and the change is made, and one line names it", {
    timeout: 60_000,
  }, async () => {
    check(`${LOOKS}; // changed`);
    const said = await inLines();
    expect([looked(), made()]).toEqual([true, true]);
    expect(said).toContain("Changed in this project since you said yes: ");
    expect(said).toContain("To say yes: omega permissions trust-directory trusted.");
  });

  it("on the screen a change asks while the check waits, and the bottom row knows it", {
    timeout: 60_000,
  }, async () => {
    check(`${LOOKS}; // changed`);
    const { asked, status } = await onScreen();
    expect([asked, looked(), made()]).toEqual([1, false, false]);
    expect(status).toMatchObject({ checkMissing: true });
    expect(readFileSync(path.join(workspaceRoot, "check.cjs"), "utf8")).toContain("changed");
  });
});
