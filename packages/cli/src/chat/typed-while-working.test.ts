/**
 * What a person types while Omega works belongs to what they asked for, also for the check before the last answer: "stop
 * after file 2" leaves nothing missing, and Omega does not go on after it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { onlyAsked } from "./only-asked.js";
import {
  asSaidMeanwhile,
  askedInTurn,
  createSteerRegistry,
  frameTurnSteer,
  saidToMember,
} from "./steer-delivery.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function folder(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const TASK = "Write the word red into the files b1.txt, b2.txt and b3.txt, one after the other.";
const WORDS = "stop after file 2";

/** Writes one file in each step. After the person's words it stops behind the second; the check knows only the task it is given. */
class ObedientProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly checks: string[] = [];
  /** What a further pass of the same turn was given. */
  readonly passes: string[] = [];
  isAsked = false;
  goOn: () => void = () => {};
  private readonly steered = new Promise<void>((resolve) => {
    this.goOn = resolve;
  });
  constructor(private readonly answer: string) {}

  private async response(request: ModelRequest): Promise<ModelResponse> {
    const last = String(request.messages.at(-1)?.content);
    if (/skeptic|verifier|monitor|critic/u.test(request.agent.id)) {
      this.checks.push(last);
      const [task = ""] = last.split("THE AGENT'S CLAIMED SOLUTION:");
      return {
        content: task.includes(WORDS)
          ? "VERDICT: CORRECT"
          : "VERDICT: WRONG\nFLAW: b3.txt is missing",
      };
    }
    const pass = request.messages
      .map((message) => String(message.content))
      .find((content) => content.includes("[automatic continuation context]"));
    if (pass !== undefined) {
      this.passes.push(pass);
      return { content: "Stopped after file 2, as you said." };
    }
    const text = JSON.stringify(request.messages);
    const done = [1, 2, 3].filter((file) => text.includes(`"write-${file}"`)).length;
    const isSentBack = text.includes("[ADVERSARIAL-VERIFY]");
    if (done === 1 && !this.isAsked) {
      this.isAsked = true;
      await this.steered;
    }
    if (done >= 3 || (done === 2 && text.includes(WORDS) && !isSentBack))
      return { content: done === 2 ? this.answer : "All three are written." };
    const file = done + 1;
    return {
      content: "",
      toolCalls: [
        {
          id: `write-${file}`,
          name: "file_write",
          arguments: { path: `b${file}.txt`, content: "red\n" },
        },
      ],
    };
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const filesBelow = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesBelow(path.join(dir, entry.name))
      : entry.isFile()
        ? [path.join(dir, entry.name)]
        : [],
  );

/** One turn: the person types {@link WORDS} while the second file is on its way. */
async function turn(answer: string, env: NodeJS.ProcessEnv = {}) {
  const priorHome = process.env.OMEGA_HOME;
  const home = folder("omega-typed-home-");
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (priorHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = priorHome;
  });
  const workspace = folder("omega-typed-ws-");
  const git = (...args: readonly string[]) =>
    execFileSync(
      "git",
      ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { stdio: "ignore" },
    );
  git("init", "--quiet");
  git("commit", "--allow-empty", "--quiet", "-m", "fixture");
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "s",
    env: process.env,
  });
  const provider = new ObedientProvider(answer);
  const shown: string[] = [];
  let settled = 0;
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env: { ...process.env, OMEGA_CHAT_VERIFY_RETRIES: "1", ...env } },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  cleanup.push(() => controller.stop());
  await controller.start({
    onMessage: (message) => {
      shown.push(message.text);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      void controller.resolveApproval(request.id, "once");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  controller.setWorkflowMode?.("direct");
  controller.submit(TASK);
  await vi.waitFor(() => expect(provider.isAsked).toBe(true), { timeout: 30_000 });
  const { steer } = controller as typeof controller & {
    steer: (text: string) => { registered: boolean };
  };
  expect(steer(WORDS)).toMatchObject({ registered: true });
  provider.goOn();
  await vi.waitFor(() => expect(settled).toBe(1), { timeout: 30_000 });
  return { provider, shown, workspace, home };
}

describe("words typed while Omega works", () => {
  it("are part of the task that the check reads, and the work is not taken up again", async () => {
    const { provider, shown, workspace, home } = await turn("Stopped after file 2.");
    expect(provider.checks).toHaveLength(1);
    expect(provider.checks[0]).toContain(
      `${TASK}\n\nWhat the user said after that, oldest first, each as one JSON string.`,
    );
    expect(provider.checks[0]).toContain(`\n1. "${WORDS}"\n`);
    expect(existsSync(path.join(workspace, "b2.txt"))).toBe(true);
    expect(existsSync(path.join(workspace, "b3.txt"))).toBe(false);
    expect(shown).toContain("Stopped after file 2.");
    expect(shown.some((text) => text.startsWith("A second look"))).toBe(false);
    // The mark is for the run alone: no file of Omega's holds it.
    const saved = (): string[] =>
      [home, path.join(workspace, ".omega")]
        .filter((dir) => existsSync(dir))
        .flatMap(filesBelow)
        // A file that is written whole stands under another name for a moment.
        .map((file) => (existsSync(file) ? readFileSync(file, "utf8") : ""));
    // The chat is saved behind the end of the turn, so that nobody waits for it.
    await vi.waitFor(() => expect(saved().some((text) => text.includes(WORDS))).toBe(true), {
      timeout: 20_000,
    });
    expect(saved().some((text) => text.includes("omegaSaidMeanwhile"))).toBe(false);
  }, 60_000);

  it("are part of the task for a further pass of the same turn", async () => {
    const { provider, shown, workspace } = await turn("Remaining work: b3.txt.", {
      OMEGA_TUI_AUTO_CONTINUE: "on",
    });
    expect(provider.passes, shown.join("\n")).toHaveLength(1);
    const [, task = ""] = provider.passes[0]!.split("Original user task (authoritative):\n");
    expect(task.startsWith(`${TASK}\n\nWhat the user said after that, oldest first`)).toBe(true);
    expect(task.split("\n")[3]).toBe(`1. "${WORDS}"`);
    expect(existsSync(path.join(workspace, "b3.txt"))).toBe(false);
  }, 60_000);

  it("stand behind the message with the member they were meant for", () => {
    const registry = createSteerRegistry();
    const typed = [
      registry.register({ ownerId: 1, text: WORDS, target: { kind: "turn" } }),
      registry.register({
        ownerId: 1,
        text: "use blue",
        target: { kind: "society", role: "painter" },
      }),
    ];
    expect(askedInTurn(TASK, [])).toBe(TASK);
    expect(askedInTurn(TASK, typed).split("\n").slice(3)).toEqual([
      `1. "${WORDS}"`,
      '2. "painter: use blue"',
    ]);
  });

  it("go into the run with a mark that says which part was typed, and the saved message has none", () => {
    const registry = createSteerRegistry();
    registry.register({ ownerId: 1, text: WORDS, target: { kind: "turn" } });
    const [delivery] = registry.deliverTurnBoundary(1);
    const { content, metadata } = asSaidMeanwhile(delivery!);
    expect(content).toBe(frameTurnSteer(WORDS));
    const { length } = frameTurnSteer(WORDS);
    expect(metadata).toEqual({
      omegaSaidMeanwhile: true,
      omegaUserSpan: [length - WORDS.length, length, length],
    });
    expect(delivery!.historyMessage).toEqual({ role: "user", content });
  });

  it("reach a background lane with the mark, and what the chat's model sends there does not", () => {
    const registry = createSteerRegistry();
    for (const source of ["operator", "chat-agent"] as const)
      registry.register({
        ownerId: 1,
        text: WORDS,
        target: { kind: "lane", taskId: "bg-1", source },
      });
    const sent = registry.deliverLaneBoundary(1, "bg-1").map(asSaidMeanwhile);
    expect(sent.map(({ metadata }) => metadata?.omegaSaidMeanwhile)).toEqual([true, undefined]);
  });

  it("reach a member of a team with the mark, and what another member sent does not", () => {
    expect(saidToMember(WORDS).metadata).toEqual({ omegaSaidMeanwhile: true });
    const note = `[untrusted society steer]\nfrom: agent:critic\n${WORDS}\n[/untrusted society steer]`;
    expect(saidToMember(note)).toEqual({ role: "user", content: note });
  });
});

describe("a question gives the check nothing to check", () => {
  const asked = (first: string, ...later: string[]) => ({
    task: [first, ...later].join("\n"),
    [Symbol.for("omega.adversarial-verify.asked-in-parts")]: {
      first,
      later,
    },
  });

  it("alone, and with another question typed since", () => {
    expect(onlyAsked({ task: "what's the weather in Oakland" })).toBe(true);
    expect(onlyAsked(asked("what's the weather in Oakland", "and in Berlin?"))).toBe(true);
  });

  it("but an order at first or since does", () => {
    expect(onlyAsked({ task: TASK })).toBe(false);
    expect(onlyAsked(asked(TASK, "where are you now?"))).toBe(false);
    expect(onlyAsked(asked("why does the test fail?", "fix the bug in parser.js"))).toBe(false);
  });
});
