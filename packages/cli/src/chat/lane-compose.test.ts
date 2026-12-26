import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBaselineBashTools,
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type DurableRunRecord,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { ChatBackgroundTaskSettlementHandler } from "./background-task-events.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { createLaneContainers, laneMayHaveRunCommands, stopLaneCompose } from "./lane-compose.js";
import { createLaneEnvironment } from "./lane-environment.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { settle } from "./lane-runtime-fixture.test-helper.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import type { WorktreeSweepFsIo } from "./worktree-sweep.js";

/**
 * A stand-in `docker` on PATH. `containers` holds one `id<TAB>project<TAB>folder` line for each running container, the
 * three things Compose's labels say; every call is logged with whether the lane's checkout still exists.
 */
const DOCKER = `#!/bin/sh
D="$(dirname "$0")"
here=gone; [ -d "$(cat "$D/checkout" 2>/dev/null || echo /nonexistent)" ] && here=there
echo "$here \${DOCKER_HOST:-default} $*" >> "$D/log"
[ -f "$D/sleep-$1" ] && sleep "$(cat "$D/sleep-$1")"
[ -f "$D/on-$1" ] && sh "$D/on-$1"
[ -f "$D/fail-$1" ] && { cat "$D/fail-$1" >&2; exit 1; }
case "$1" in
  ps) p="\${3#label=com.docker.compose.project=}"
      [ -f "$D/containers" ] && awk -F '\\t' -v p="$p" '$2 == p { print $1 "\\t" $3 }' "$D/containers" || true ;;
  stop) shift; until mkdir "$D/lock" 2>/dev/null; do [ -d "$D" ] || exit 1; sleep 0.02; done
        for c in "$@"; do awk -F '\\t' -v c="$c" '$1 != c' "$D/containers" > "$D/next"; mv "$D/next" "$D/containers"; done; rmdir "$D/lock" ;;
esac
`;

let root: string;
let bin: string;
const set = (name: string, text: string): void => writeFileSync(path.join(bin, name), text);
const read = (name: string): string =>
  existsSync(path.join(bin, name)) ? readFileSync(path.join(bin, name), "utf8") : "";
const calls = (): string[] => read("log").split("\n").filter(Boolean);
const running = (): string[] =>
  read("containers")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t")[0]!);
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: `${bin}:/usr/bin:/bin`,
  HOME: root,
  ...extra,
});
const laneEnv = (): NodeJS.ProcessEnv => env({ OMEGA_HOME: path.join(root, ".omega") });

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lane-compose-")));
  bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "docker"), DOCKER, { mode: 0o755 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // A git that a test left at work can still write there.
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe.skipIf(process.platform === "win32")("stopLaneCompose", () => {
  const stop = async (
    over: Partial<Parameters<typeof stopLaneCompose>[0]> = {},
  ): Promise<string> => {
    const said: string[] = [];
    await stopLaneCompose({
      taskId: "bg-1",
      project: "omega-lane-a",
      checkout: path.join(root, "checkout"),
      env: env(),
      say: (text) => {
        said.push(text);
      },
      ...over,
    });
    return said.join("");
  };
  beforeEach(() => mkdirSync(path.join(root, "checkout")));

  it("stops the containers of exactly this project and folder, and leaves every other one", async () => {
    const checkout = path.join(root, "checkout");
    set(
      "containers",
      [
        `own\tomega-lane-a\t${checkout}`,
        `sub\tomega-lane-a\t${checkout}/infra`,
        `other-project\tomega-lane-b\t${checkout}`,
        `longer-name\tomega-lane-a2\t${checkout}`,
        `beside\tomega-lane-a\t${checkout}-2`,
        `no-folder\tomega-lane-a\t`,
      ].join("\n"),
    );
    const said = await stop();
    expect(running()).toEqual(["other-project", "longer-name", "beside", "no-folder"]);
    expect(calls().at(-1)).toContain("stop own sub");
    expect(said).toContain("Stopping 2 Docker Compose containers that bg-1 started.");
    expect(said).toContain("docker compose -p omega-lane-a down");
    expect(said).toContain(
      "Left running: 2 Docker Compose containers that bg-1 started from a folder outside its worktree.",
    );
  });

  it("knows the checkout when Compose wrote its folder through a link", async () => {
    symlinkSync(root, path.join(root, "link"));
    set(
      "containers",
      `a\tomega-lane-a\t${path.join(root, "checkout")}\nb\tomega-lane-a\t${path.join(root, "link", "checkout")}\n`,
    );
    await stop({ checkout: path.join(root, "link", "checkout") });
    expect(running()).toEqual([]);
  });

  it("says nothing when nothing runs, and nothing when there is no docker", async () => {
    expect(await stop()).toBe("");
    expect(calls()).toHaveLength(1);
    rmSync(path.join(bin, "docker"));
    expect(await stop({ env: { PATH: bin } })).toBe("");
  });

  it("says Docker's own reason when it cannot look or cannot stop", async () => {
    set(
      "fail-ps",
      "\nCannot connect to the Docker daemon at tcp://far:2375.\u001b[2J Is it running?\nmore\n",
    );
    const looked = await stop();
    expect(looked).toContain(
      "Could not check whether bg-1 left Docker Compose containers running: Cannot connect to the Docker daemon at tcp://far:2375.\\u001b[2J Is it running?\n",
    );
    expect(looked).toContain("docker compose -p omega-lane-a stop");
    rmSync(path.join(bin, "fail-ps"));
    set("containers", `own\tomega-lane-a\t${path.join(root, "checkout")}\n`);
    set("fail-stop", "Error response from daemon: permission denied\n");
    expect(await stop()).toContain(
      "The Docker Compose containers of bg-1 may still be running: Error response from daemon: permission denied",
    );
  });

  it.each([
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    "failed to connect to the docker API at unix:///Users/me/.docker/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /Users/me/.docker/run/docker.sock: connect: no such file or directory",
    "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: dial unix /var/run/docker.sock: connect: permission denied",
    'error during connect: this error may indicate that the docker daemon is not running: Get "http://%2F%2F.%2Fpipe%2Fdocker_engine/v1.45/containers/json": open //./pipe/docker_engine: The system cannot find the file specified.',
    "failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine; check if the path is correct and if the daemon is running",
  ])(
    "says nothing when the Docker of this computer is not there for the lane: %s",
    async (words) => {
      set("fail-ps", `${words}\n`);
      expect(await stop()).toBe("");
    },
  );

  it("does not wait longer than it may for a Docker that hangs", async () => {
    set("sleep-ps", "20");
    const started = Date.now();
    expect(await stop({ withinMs: 500 })).toContain("Docker did not answer within 1s");
    rmSync(path.join(bin, "sleep-ps"));
    set("containers", `own\tomega-lane-a\t${path.join(root, "checkout")}\n`);
    set("sleep-stop", "20");
    expect(await stop({ withinMs: 1_500 })).toContain(
      "may still be running: Docker did not answer within",
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("also asks the Docker a lane reaches without the chat's own DOCKER_HOST", async () => {
    set("containers", `own\tomega-lane-a\t${path.join(root, "checkout")}\n`);
    await stop({ env: env({ DOCKER_HOST: "tcp://elsewhere" }) });
    expect(
      calls()
        .filter((call) => call.includes(" ps "))
        .map((call) => call.split(" ")[1])
        .sort(),
    ).toEqual(["default", "tcp://elsewhere"]);
    expect(calls().filter((call) => call.includes(" stop "))).toEqual([
      expect.stringContaining("default stop own"),
    ]);
    set("log", "");
    await stop({
      env: env({ DOCKER_HOST: "tcp://elsewhere", OMEGA_CHAT_SECRET_ENV: "DOCKER_HOST" }),
    });
    expect(calls().map((call) => call.split(" ")[1])).toEqual(["tcp://elsewhere"]);
  });

  it.each([true, false])(
    "leaves them alone in a checkout that another open window has (%s)",
    async (isElsewhere) => {
      const checkout = path.join(root, "checkout");
      const project = createLaneEnvironment({ laneId: "chat/bg-1" }).composeProjectName;
      set("containers", `c-1\t${project}\t${checkout}\n`);
      const stopped = await createLaneContainers({
        sessionId: "chat",
        env: env(),
        lanes: [],
        sleep: async () => {},
        say: () => {},
        mustStay: async (asked) => isElsewhere && asked === checkout,
      }).stop({ id: "bg-1" }, checkout);
      expect(stopped).toBe(!isElsewhere);
      expect(running()).toEqual(isElsewhere ? ["c-1"] : []);
    },
  );

  it("reads from a lane's receipt whether it may have run a command", () => {
    const receipt = (tools: readonly string[], more: object = {}) => ({
      protocol: "omega-chat-background-execution/v1" as const,
      availableTools: [],
      tools: tools.map((name) => ({ name, ok: true })),
      observedResults: tools.length,
      truncatedResults: 0,
      settled: true,
      ...more,
    });
    expect(laneMayHaveRunCommands(receipt(["file_read"]))).toBe(false);
    expect(laneMayHaveRunCommands(receipt(["file_read", "terminal_exec"]))).toBe(true);
    expect(laneMayHaveRunCommands(receipt([], { truncatedResults: 3 }))).toBe(true);
    expect(laneMayHaveRunCommands(receipt([], { settled: false }))).toBe(true);
    expect(laneMayHaveRunCommands(undefined)).toBe(true);
    const attempt = (tools: readonly string[]) => ({
      ...receipt(tools),
      ordinal: 1,
      kind: "start" as const,
    });
    expect(
      laneMayHaveRunCommands(receipt([], { attempts: [attempt(["shell"]), attempt([])] })),
    ).toBe(true);
  });
});

const CODER: ChatSubAgentDescriptor = {
  id: "coder",
  name: "Coder",
  scope: "all",
  instructions: "Edit in the worktree.",
};

const REAL_GIT = { timeout: 30_000 }; // real git, and a Docker that takes its time
describe.skipIf(process.platform === "win32")(
  "a background lane's Compose containers",
  REAL_GIT,
  () => {
    /**
     * Every lane makes one shell call and then answers. A container of its own Compose project starts first, and one that
     * is somebody else's is there all along.
     */
    let modelRequests = 0;
    const laneModel = (command: string | undefined, requests: ModelRequest[]): ModelProvider => ({
      id: "lane-compose-provider",
      supports: ["text"],
      generate: async (request: ModelRequest): Promise<ModelResponse> => {
        modelRequests += 1;
        requests.push(request);
        const prompt = request.messages.map((message) => String(message.content)).join("\n");
        const id = /^Task id: (.+)$/mu.exec(prompt)?.[1] ?? "";
        if (command === undefined || request.messages.some((message) => message.role === "tool")) {
          if (existsSync(path.join(bin, `model-fails-${id}`))) throw new Error("the model is down");
          while (existsSync(path.join(bin, "model-waits")))
            await new Promise((resolve) => setTimeout(resolve, 20));
          return { content: "done" };
        }
        const checkout = /^Worktree path: (.+)$/mu.exec(prompt)![1]!;
        set("checkout", checkout);
        const project = createLaneEnvironment({
          laneId: `compose-session/${id}`,
        }).composeProjectName;
        writeFileSync(path.join(bin, "containers"), `c-${id}\t${project}\t${checkout}\n`, {
          flag: "a",
        });
        return {
          content: "",
          toolCalls: [
            {
              id: `call-${id}`,
              name: "shell",
              arguments: { command: command.replaceAll("$ID", id) },
            },
          ],
        };
      },
    });
    beforeEach(() => set("containers", "somebody-else\tshop\t/srv/shop\n"));
    const fixture = async (
      command: string | undefined,
      over: {
        sessionRecord?: DurableRunRecord;
        sessionStore?: InMemoryDurableRunStore;
        json?: boolean;
        isTty?: boolean;
        sessionId?: string;
        worktreeSweepFs?: WorktreeSweepFsIo;
        onTaskSettled?: ChatBackgroundTaskSettlementHandler;
      } = {},
    ) => {
      const workspaceRoot = path.join(root, "work");
      const sessionId = over.sessionId ?? "compose-session";
      if (!existsSync(workspaceRoot)) {
        mkdirSync(workspaceRoot);
        const git = (...args: string[]): void => {
          execFileSync(
            "git",
            [
              "-C",
              workspaceRoot,
              "-c",
              "user.name=t",
              "-c",
              "user.email=t@example.invalid",
              ...args,
            ],
            { stdio: "ignore" },
          );
        };
        git("init", "-q");
        writeFileSync(path.join(workspaceRoot, "a.txt"), "hello\n");
        git("add", ".");
        git("commit", "-qm", "init");
        recordDirectoryTrustDecision({
          workspaceRoot,
          decision: "trusted",
          sessionId: "compose-session",
          env: laneEnv(),
        });
      }
      const requests: ModelRequest[] = [];
      const provider = laneModel(command, requests);
      const memory = new InMemoryMemoryStore();
      const tools = createBaselineBashTools({ loginShell: false }).filter(
        (tool) => tool.name === "shell",
      );
      const app = createOmega({ providers: [provider], memory, tools });
      const sessionStore = over.sessionStore ?? new InMemoryDurableRunStore();
      const agent: AgentSpec = {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "fixture",
        model: provider.id,
        tools: ["shell"],
      };
      const sessionRecord =
        over.sessionRecord ??
        (await sessionStore.create({
          agent,
          input: { input: "", sessionId, workspaceId: "compose-project" },
          metadata: { chatSessionId: sessionId, projectId: "compose-project" },
        }));
      const out: string[] = [];
      const runtime = await createChatBackgroundRuntime({
        browserOriginPolicy: browserOriginPolicyFromConfig({}),
        app,
        provider,
        memory,
        tools,
        io: {
          env: laneEnv(),
          stdout: {
            write: (text: string) => {
              out.push(String(text));
              return true;
            },
          },
        },
        isTty: over.isTty ?? false,
        json: over.json ?? false,
        sessionStore,
        sessionRecord,
        sessionId,
        projectId: "compose-project",
        workspaceRoot,
        getAgentSpec: () => agent,
        getHistory: () => [],
        approvedCommandPrefixes: () => [],
        permissionMode: () => "full-access",
        verificationCommand: "true",
        maxRetries: 0,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        subagents: [CODER],
        ...(over.onTaskSettled !== undefined ? { onTaskSettled: over.onTaskSettled } : {}),
        worktreeSweepFs: over.worktreeSweepFs ?? {
          listCandidates: () => [],
          directorySizeBytes: () => 0,
          removeDirectory: () => {},
        },
      });
      return { runtime, out: () => out.join(""), sessionStore, sessionRecord, requests };
    };
    /** The chat ends and leaves its lanes to the next one. */
    const leave = async (
      runtime: Awaited<ReturnType<typeof createChatBackgroundRuntime>>,
    ): Promise<void> => {
      runtime.detachForExit();
      await runtime.reportKeptWork();
    };
    /** Docker was asked and told to stop this lane's container while its checkout was still there. */
    const expectStopped = (id = "bg-1"): void => {
      expect(running()).not.toContain(`c-${id}`);
      expect(running()).toContain("somebody-else");
      expect(calls().map((call) => call.split(" ").slice(0, 3).join(" "))).toEqual([
        "there default ps",
        "there default stop",
      ]);
    };

    it.each([true, false])(
      "stops them before a lane without changes gives its checkout back, and says so (at a terminal: %s)",
      async (isTty) => {
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const { runtime, out } = await fixture("true", { isTty });
        await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "start the stack" });
        await settle(runtime);
        expect(runtime.tasks[0]).toMatchObject({ status: "done" });
        expect(runtime.tasks[0]?.worktree).toBeUndefined();
        expectStopped();
        // Without a terminal a script reads the output, and Docker is not what it asked about.
        const beside = stderr.mock.calls.map((call) => String(call[0])).join("");
        const [here, notHere] = isTty ? [out(), beside] : [beside, out()];
        expect(here).toContain("Stopping 1 Docker Compose container that bg-1 started.");
        expect(notHere).not.toContain("Docker");
      },
    );

    it("never asks Docker for a lane that ran no command", async () => {
      const { runtime } = await fixture(undefined);
      await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "just answer" });
      await settle(runtime);
      expect(runtime.tasks[0]?.worktree).toBeUndefined();
      await runtime.shutdown();
      expect(calls()).toEqual([]);
    });

    it("never asks Docker for a lane that is cancelled before its first command", async () => {
      const { runtime } = await fixture(undefined);
      set("model-waits", "");
      const before = modelRequests;
      await runtime.startBackgroundTask("coder start the stack", false);
      await vi.waitFor(() => expect(modelRequests).toBe(before + 1), { timeout: 10_000 });
      await runtime.cancelBackgroundTask("bg-1", false);
      rmSync(path.join(bin, "model-waits"));
      expect(runtime.tasks[0]?.worktree).toBeUndefined();
      expect(calls()).toEqual([]);
    });

    it("leaves them running while a changed checkout waits for review, and stops them when it is merged", async () => {
      const { runtime } = await fixture("echo change >> a.txt");
      await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(runtime);
      expect(running()).toContain("c-bg-1");
      await merge(runtime);
      expect(runtime.tasks[0]?.worktree).toBeUndefined();
      expectStopped();
    });

    /** A merge turn that took the lane's change into the workspace. */
    const merge = (
      runtime: Awaited<ReturnType<typeof fixture>>["runtime"],
      artifactId = runtime.tasks[0]!.artifact!.id,
    ) => {
      writeFileSync(path.join(root, "work", "a.txt"), "hello\nchange\n");
      return runtime.recordMergeReceipt({
        taskId: "bg-1",
        artifactId,
        turn: 1,
        deltas: [{ path: "a.txt", before: "hello\n", after: "hello\nchange\n" }],
      });
    };
    const followUp = (
      runtime: Awaited<ReturnType<typeof fixture>>["runtime"],
      id: string,
      source: "operator" | "chat-agent" = "operator",
    ) => runtime.continueBackgroundTask({ id, message: "add the second part", source });

    it.each(["stop", "ps"])(
      "takes no follow-up into a merged checkout while docker %s keeps its deletion waiting",
      async (slow) => {
        const { runtime } = await fixture("echo change >> a.txt");
        await runtime.startBackgroundTaskFromTool({
          agentId: "coder",
          task: "start the stack and edit",
        });
        await settle(runtime);
        const checkout = runtime.tasks[0]!.worktree!.path;
        set(`sleep-${slow}`, "2");
        const refused = { ok: false, id: "bg-1", reason: "worktree_released", status: "done" };

        const merged = merge(runtime);
        expect(await followUp(runtime, "bg-1")).toEqual(refused);
        await vi.waitFor(() => expect(calls().at(-1)).toContain(` ${slow} `), { timeout: 10_000 });
        expect(await followUp(runtime, "bg-1")).toEqual(refused);
        expect(await followUp(runtime, "bg-1", "chat-agent")).toEqual(refused);
        expect(existsSync(checkout)).toBe(true);

        await merged;
        expect(existsSync(checkout)).toBe(false);
        expect(runtime.tasks[0]).toMatchObject({ status: "done" });
        expectStopped();
      },
    );

    it("takes a follow-up again when the merged checkout had to stay", async () => {
      const { runtime } = await fixture("echo change >> a.txt");
      // No recovery patch can be written, so the checkout holds the only copy of the work.
      mkdirSync(path.join(root, "work", ".omega"), { recursive: true });
      writeFileSync(path.join(root, "work", ".omega", "background-recovery"), "");
      await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(runtime);
      await merge(runtime);
      expect(existsSync(runtime.tasks[0]!.worktree!.path)).toBe(true);
      expect(await followUp(runtime, "bg-1")).toMatchObject({ ok: true, mode: "continued" });
      await settle(runtime);
    });

    it("keeps the checkout of a merged lane that a follow-up works in already", async () => {
      const { runtime } = await fixture("echo change >> a.txt");
      await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(runtime);
      const reviewed = runtime.tasks[0]!.artifact!.id;
      set("model-waits", "");
      expect(await followUp(runtime, "bg-1")).toMatchObject({ ok: true, mode: "continued" });
      await merge(runtime, reviewed);
      expect(existsSync(runtime.tasks[0]!.worktree!.path)).toBe(true);
      expect(calls()).toEqual([]);
      rmSync(path.join(bin, "model-waits"));
      await settle(runtime);
      expect(runtime.tasks[0]).toMatchObject({ status: "done" });
    });

    it("stops them when the chat closes, and says an error on the terminal before the checkout goes", async () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const said = (): string => stderr.mock.calls.map((call) => String(call[0])).join("");
      const first = await fixture("echo change >> a.txt");
      await first.runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(first.runtime);
      await first.runtime.shutdown();
      expect(first.runtime.tasks[0]?.worktree).toBeUndefined();
      expectStopped();
      expect(said()).toContain("Stopping 1 Docker Compose container that bg-1 started.");
      expect(first.out()).not.toContain("Docker Compose");

      set("log", "");
      set("fail-ps", "Error response from daemon: too busy\n");
      const second = await fixture("echo change >> a.txt");
      await second.runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(second.runtime);
      const checkout = second.runtime.tasks[0]!.worktree!.path;
      let there: boolean | undefined;
      stderr.mockImplementation((text) => {
        if (String(text).includes("Could not check")) there = existsSync(checkout);
        return true;
      });
      await second.runtime.shutdown();
      expect(said()).toContain(
        "Could not check whether bg-1 left Docker Compose containers running: Error response from daemon: too busy",
      );
      expect(there).toBe(true);
      expect(existsSync(checkout)).toBe(false);
    });

    it("does not keep a closing chat waiting for a Docker that hangs", async () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const { runtime } = await fixture("echo change >> a.txt");
      await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(runtime);
      set("sleep-ps", "20");
      const started = Date.now();
      await runtime.shutdown();
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(runtime.tasks[0]?.worktree).toBeUndefined();
      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain(
        "Docker did not answer within 1s",
      );
    });

    it("stops them when a lane is cancelled in the middle of its command", async () => {
      const { runtime } = await fixture("sleep 30");
      await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack in the foreground",
      });
      await vi.waitFor(
        () => {
          expect(running()).toContain("c-bg-1");
        },
        { timeout: 10_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      await runtime.cancelBackgroundTask("bg-1", false);
      expect(runtime.tasks[0]?.worktree).toBeUndefined();
      expectStopped();
    });

    it("leaves them running when a second window of the chat closes, and stops them with the last one", async () => {
      const first = await fixture("echo change >> a.txt");
      await first.runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack",
      });
      await settle(first.runtime);
      const sessionRecord = (await first.sessionStore.get(first.sessionRecord.id))!;
      const second = await fixture(undefined, { sessionStore: first.sessionStore, sessionRecord });
      expect(second.runtime.tasks[0]?.worktree?.path).toBe(first.runtime.tasks[0]?.worktree?.path);
      await second.runtime.shutdown();
      expect(running()).toContain("c-bg-1");
      expect(calls()).toEqual([]);
      await first.runtime.shutdown();
      expectStopped();
    });

    it("stops them for a lane of an earlier session, whose saved receipt lists the command", async () => {
      const first = await fixture("echo change >> a.txt");
      await first.runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(first.runtime);
      await leave(first.runtime);
      expect(running()).toContain("c-bg-1");
      const sessionRecord = (await first.sessionStore.list()).find(
        (record) => record.id === first.sessionRecord.id,
      )!;
      const second = await fixture(undefined, { sessionStore: first.sessionStore, sessionRecord });
      await merge(second.runtime);
      expect(second.runtime.tasks[0]?.worktree).toBeUndefined();
      expectStopped();
    });

    it("stops those of the run before when a resumed lane runs no command itself", async () => {
      const first = await fixture("true");
      set("model-fails-bg-1", "");
      await first.runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack",
      });
      await settle(first.runtime);
      expect(first.runtime.tasks[0]).toMatchObject({ status: "failed" });
      await leave(first.runtime);
      expect(running()).toContain("c-bg-1");
      rmSync(path.join(bin, "model-fails-bg-1"));
      const sessionRecord = (await first.sessionStore.get(first.sessionRecord.id))!;
      const second = await fixture(undefined, { sessionStore: first.sessionStore, sessionRecord });
      expect(await second.runtime.resumeBackgroundTask("bg-1", false)).toContain("resumed");
      await settle(second.runtime);
      expect(second.runtime.tasks[0]).toMatchObject({ status: "done" });
      expect(second.runtime.tasks[0]?.worktree).toBeUndefined();
      expectStopped();
    });

    it.each(["cancelled", "merged"])(
      "keeps a checkout that got new work while the containers of a %s lane stopped",
      async (end) => {
        const { runtime } = await fixture(
          end === "cancelled" ? "echo change >> a.txt; sleep 30" : "echo change >> a.txt",
        );
        await runtime.startBackgroundTaskFromTool({
          agentId: "coder",
          task: "start the stack and edit",
        });
        const checkout = runtime.tasks[0]!.worktree!.path;
        if (end === "merged") await settle(runtime);
        else
          await vi.waitFor(
            () => expect(readFileSync(path.join(checkout, "a.txt"), "utf8")).toContain("change"),
            { timeout: 10_000 },
          );
        const person = `git -C ${checkout} -c user.name=t -c user.email=t@example.invalid`;
        set("on-stop", `${person} checkout -q --detach; ${person} commit -q --allow-empty -m mine`);
        const receipt =
          end === "merged"
            ? await merge(runtime)
            : await runtime.cancelBackgroundTask("bg-1", false);
        expect(running()).toEqual(["somebody-else"]);
        expect(existsSync(checkout)).toBe(true);
        expect(runtime.tasks[0]?.worktree?.path).toBe(checkout);
        if (end === "cancelled")
          expect(receipt).toContain(
            `kept     : ${checkout}: it holds commits that are in no other branch`,
          );
      },
    );

    it.each(["finds no container", "gives an error"])(
      "keeps a checkout that got new work while Docker was asked and %s",
      async (answer) => {
        const { runtime } = await fixture("echo change >> a.txt");
        await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "start and edit" });
        await settle(runtime);
        const checkout = runtime.tasks[0]!.worktree!.path;
        set("containers", "somebody-else\tshop\t/srv/shop\n");
        if (answer === "gives an error") set("fail-ps", "Error response from daemon: too busy\n");
        const person = `git -C ${checkout} -c user.name=t -c user.email=t@example.invalid`;
        set("on-ps", `${person} checkout -q --detach; ${person} commit -q --allow-empty -m mine`);
        await merge(runtime);
        expect(existsSync(checkout)).toBe(true);
        expect(runtime.tasks[0]?.worktree?.path).toBe(checkout);
      },
    );

    it("stops them when a later chat deletes the old checkout of a chat that left it", async () => {
      const first = await fixture("echo change >> a.txt");
      await first.runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "start the stack and edit",
      });
      await settle(first.runtime);
      await leave(first.runtime);
      const checkout = first.runtime.tasks[0]!.worktree!.path;
      const removed: string[] = [];
      const later = (mtimeMs: number) =>
        fixture(undefined, {
          sessionStore: first.sessionStore,
          isTty: true,
          sessionId: "later-session",
          worktreeSweepFs: {
            listCandidates: () => [{ path: checkout, mtimeMs }],
            directorySizeBytes: () => 0,
            removeDirectory: (dir) => {
              rmSync(dir, { recursive: true, force: true });
              removed.push(dir);
            },
          },
        });

      await later(Date.now());
      expect(removed).toEqual([]);
      expect(calls()).toEqual([]);
      expect(running()).toContain("c-bg-1");

      const { out } = await later(0);
      expect(removed).toEqual([checkout]);
      expectStopped();
      expect(out()).toContain(
        "Stopping 1 Docker Compose container that bg-1 of an earlier chat started.",
      );
    });

    it("stops those of the best-of attempt that lost, then the winner's when the group's checkout goes", async () => {
      // bg-1 is the group; bg-2 and bg-3 are its attempts.
      const { runtime } = await fixture(
        "echo change >> a.txt; [ $ID = bg-2 ] || echo more >> a.txt",
      );
      await runtime.startBackgroundTask("coder --tries 2 start the stack and edit", false);
      await settle(runtime);
      const group = runtime.tasks.find((task) => task.id === "bg-1")!;
      expect(group.bestOf?.winnerId, group.error).toBe("bg-2");
      expect(running()).toEqual(["somebody-else", "c-bg-2"]);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await runtime.shutdown();
      expect(group.worktree).toBeUndefined();
      expect(running()).toEqual(["somebody-else"]);
    });

    it("starts nothing in the checkouts of the best-of attempts that lost while Docker stops them", async () => {
      const { runtime } = await fixture(
        "echo change >> a.txt; [ $ID = bg-2 ] || echo more >> a.txt",
      );
      set("model-fails-bg-4", "");
      set("sleep-stop", "1");
      await runtime.startBackgroundTask("coder --tries 3 start the stack and edit", false);
      await vi.waitFor(() => expect(calls().at(-1)).toContain(" stop c-bg-3"), { timeout: 20_000 });
      expect(await followUp(runtime, "bg-3")).toMatchObject({
        ok: false,
        reason: "worktree_released",
      });
      // bg-4 failed and waits for its turn: neither command may start it in the checkout that goes next.
      expect(await followUp(runtime, "bg-4")).toMatchObject({
        ok: false,
        reason: "worktree_released",
        status: "failed",
      });
      expect(await runtime.resumeBackgroundTask("bg-4", false)).toBe(
        "\n  Not resumed: bg-4 — its worktree is being released (worktree_releasing, status failed). Try again in a few seconds.\n",
      );
      expect(await runtime.resumeBackgroundTask("bg-4", true)).toContain(
        '"reason":"worktree_releasing"',
      );
      await settle(runtime);
      expect(running()).toEqual(["somebody-else", "c-bg-2"]);
      expect(await runtime.resumeBackgroundTask("bg-4", false)).not.toContain("Not resumed");
      await settle(runtime);
    });

    it("takes no follow-up to the best-of attempt that won while Docker stops the others", async () => {
      const { runtime } = await fixture(
        "echo change >> a.txt; [ $ID = bg-3 ] || echo more >> a.txt",
      );
      set("sleep-stop", "1");
      await runtime.startBackgroundTask("coder --tries 2 start the stack and edit", false);
      await vi.waitFor(() => expect(calls().at(-1)).toContain(" stop c-bg-2"), { timeout: 20_000 });
      const group = runtime.tasks.find((task) => task.id === "bg-1")!;
      expect(group).toMatchObject({ status: "done", bestOf: { winnerId: "bg-3" } });
      // The checkout is the group's now, which deletes it when it is merged.
      const checkout = group.worktree!.path;
      const refused = { ok: false, id: "bg-3", reason: "worktree_released", status: "done" };
      expect(await followUp(runtime, "bg-3")).toEqual(refused);
      expect(await followUp(runtime, "bg-3", "chat-agent")).toEqual(refused);
      await settle(runtime);
      expect(await followUp(runtime, "bg-3")).toEqual(refused);
      expect(existsSync(checkout)).toBe(true);
      expect(running()).toEqual(["somebody-else", "c-bg-3"]);
    });

    it.each(["the result is saved", "Docker stops the others"])(
      "never says that a best-of group failed when a follow-up comes while %s",
      async (moment) => {
        const settled: string[] = [];
        const { runtime, sessionStore } = await fixture(
          "echo change >> a.txt; [ $ID = bg-2 ] || echo more >> a.txt",
          {
            onTaskSettled: ({ task, status }) => {
              if (task.id === "bg-1") settled.push(status);
            },
          },
        );
        const group = () => runtime.tasks.find((task) => task.id === "bg-1")!;
        const continued = async () => {
          set("model-waits", "");
          expect(await followUp(runtime, "bg-1")).toMatchObject({ ok: true, mode: "continued" });
        };
        let early: Promise<void> | undefined;
        const saved: (string | undefined)[] = [];
        const update = sessionStore.update.bind(sessionStore);
        vi.spyOn(sessionStore, "update").mockImplementation(async (...args) => {
          if (moment === "the result is saved" && group()?.status === "done") {
            early ??= continued();
            await early;
          }
          saved.push(
            restoreBackgroundTaskRecords({ metadata: args[1].metadata } as DurableRunRecord)[0]
              ?.status,
          );
          return update(...args);
        });
        set("sleep-stop", "1");
        await runtime.startBackgroundTask("coder --tries 2 start the stack and edit", false);
        await vi.waitFor(() => expect(calls().at(-1)).toContain(" stop c-bg-3"), {
          timeout: 20_000,
        });
        // The result is out before the wait for Docker.
        expect(settled).toEqual(["done"]);
        if (early === undefined) {
          expect(saved).toContain("done");
          await continued();
        }
        await vi.waitFor(() => expect(runtime.tasks[2]?.worktree).toBeUndefined(), {
          timeout: 10_000,
        });
        expect(running()).not.toContain("c-bg-3");
        expect(group().status).toBe("running");
        expect(settled).toEqual(["done"]);
        rmSync(path.join(bin, "model-waits"));
        await settle(runtime);
        expect(settled).toEqual(["done", "done"]);
        expect(existsSync(group().worktree!.path)).toBe(true);
      },
      30_000,
    );

    it("stops those of every attempt at the same time when a best-of group is cancelled", async () => {
      const { runtime } = await fixture("touch ran; sleep 30");
      // Each `docker stop` waits up to 5 seconds for a second one beside it.
      set(
        "on-stop",
        `D="$(dirname "$0")"; : > "$D/at-$$"; n=0
         until [ "$(ls "$D" | grep -c '^at-')" -ge 2 ] || [ $n -ge 100 ]; do sleep 0.05; n=$((n + 1)); done
         [ $n -lt 100 ] && : > "$D/together"; sleep 0.3; rm "$D/at-$$"`,
      );
      await runtime.startBackgroundTask("coder --tries 2 start the stack", false);
      // The stand-in containers are there before the commands run; a lane without a command is not asked about.
      await vi.waitFor(
        () => {
          for (const attempt of runtime.tasks.slice(1))
            expect(existsSync(path.join(attempt.worktree!.path, "ran"))).toBe(true);
        },
        { timeout: 10_000 },
      );
      await runtime.cancelBackgroundTask("bg-1", false);
      expect(running()).toEqual(["somebody-else"]);
      expect(existsSync(path.join(bin, "together"))).toBe(true);
    });

    it("stops every attempt of a cancelled best-of group before it waits for Docker", async () => {
      const { runtime } = await fixture("touch ran; sleep 1");
      // Longer than the rest of an attempt's command, so an attempt left alone would go on to its next request.
      set("sleep-stop", "3");
      await runtime.startBackgroundTask("coder --tries 3 start the stack", false);
      const attempts = runtime.tasks.slice(1);
      const checkouts = attempts.map((attempt) => attempt.worktree!.path);
      await vi.waitFor(
        () => {
          for (const checkout of checkouts)
            expect(existsSync(path.join(checkout, "ran"))).toBe(true);
        },
        { timeout: 10_000 },
      );
      const before = modelRequests;
      const cancelled = runtime.cancelBackgroundTask("bg-1", false);
      expect(attempts.map((attempt) => attempt.status)).toEqual(Array(3).fill("cancelled"));
      await vi.waitFor(() => expect(calls().at(-1)).toContain(" stop "), { timeout: 10_000 });
      expect(await cancelled).toContain(" worktree released.");
      await settle(runtime);
      expect(modelRequests).toBe(before);
      expect(attempts.map((attempt) => attempt.status)).toEqual(Array(3).fill("cancelled"));
      expect(checkouts.filter((checkout) => existsSync(checkout))).toEqual([]);
      expect(running()).toEqual(["somebody-else"]);
    });

    it("stops a follow-up that runs in a best-of group when the group is cancelled", async () => {
      const { runtime } = await fixture(
        "echo change >> a.txt; [ $ID = bg-2 ] || echo more >> a.txt",
      );
      set("model-fails-bg-4", "");
      await runtime.startBackgroundTask("coder --tries 3 start the stack and edit", false);
      await settle(runtime);
      const group = runtime.tasks[0]!;
      const resumed = runtime.tasks[3]!;
      rmSync(path.join(bin, "model-fails-bg-4"));
      set("model-waits", "");
      const before = modelRequests;
      expect(await followUp(runtime, "bg-1")).toMatchObject({ ok: true, mode: "continued" });
      // The attempt that failed is at work again too. Each sends one request for its command and one after it.
      expect(await runtime.resumeBackgroundTask("bg-4", false)).not.toContain("Not resumed");
      await vi.waitFor(() => expect(modelRequests).toBe(before + 4), { timeout: 10_000 });
      const receipt = JSON.parse(await runtime.cancelBackgroundTask("bg-1", true)).cancelTask;
      expect(receipt).toMatchObject({
        abortedInFlight: true,
        worktreeReleased: false,
        worktreeKept: "it holds the work of the lane's earlier attempts",
      });
      rmSync(path.join(bin, "model-waits"));
      await settle(runtime);
      expect(modelRequests).toBe(before + 4);
      expect(resumed).toMatchObject({ status: "cancelled" });
      expect(resumed.worktree).toBeUndefined();
      expect(group).toMatchObject({ status: "cancelled", error: "cancelled by operator" });
      // It holds the work of the attempt that won.
      expect(readFileSync(path.join(group.worktree!.path, "a.txt"), "utf8")).toContain("change");
    });

    it("does not call a worktree kept that was deleted while the best-of group was cancelled", async () => {
      const { runtime } = await fixture("touch ran; sleep 30");
      await runtime.startBackgroundTask("coder --tries 2 start the stack", false);
      // As when an attempt without changes gives its own checkout back at that moment.
      const { path: checkout } = runtime.tasks[2]!.worktree!;
      execFileSync("git", [
        "-C",
        path.join(root, "work"),
        "worktree",
        "remove",
        "--force",
        checkout,
      ]);
      expect(await runtime.cancelBackgroundTask("bg-1", false)).toContain(" worktree released.");
    });

    it.each(["alone", "in a best-of group"])(
      "aborts the request of a follow-up that is cancelled %s, and says why the checkout stays",
      async (where) => {
        const { runtime, requests } = await fixture(
          "echo change >> a.txt; [ $ID != bg-3 ] || echo more >> a.txt",
        );
        const tries = where === "alone" ? "" : "--tries 2 ";
        await runtime.startBackgroundTask(`coder ${tries}start the stack and edit`, false);
        await settle(runtime);
        set("model-waits", "");
        const before = modelRequests;
        expect(await followUp(runtime, "bg-1")).toMatchObject({ ok: true, mode: "continued" });
        // A lane goes on from its own transcript. The group has none, so its follow-up makes the shell call again.
        const sent = before + (where === "alone" ? 1 : 2);
        await vi.waitFor(() => expect(modelRequests).toBe(sent), { timeout: 10_000 });
        expect(requests.at(-1)!.signal?.aborted).toBe(false);
        // Nothing else is at work, so only the follow-up's own request can be meant.
        const receipt = await runtime.cancelBackgroundTask("bg-1", false);
        expect(requests.at(-1)!.signal?.aborted).toBe(true);
        expect(receipt).toContain("runtime aborted; the lane stopped spending. worktree kept.");
        const { path: checkout } = runtime.tasks[0]!.worktree!;
        expect(receipt).toContain(
          `kept     : ${checkout}: it holds the work of the lane's earlier attempts`,
        );
        expect(receipt).not.toContain("retries");
        rmSync(path.join(bin, "model-waits"));
        await settle(runtime);
        expect(modelRequests).toBe(sent);
      },
      30_000,
    );

    it("waits for the runs of a cancelled best-of group, and says when one has not stopped yet", async () => {
      const { runtime } = await fixture("touch ran");
      set("model-waits", "");
      const start = async (): Promise<ChatBackgroundTask> => {
        const known = runtime.tasks.length;
        await runtime.startBackgroundTask("coder --tries 2 start the stack", false);
        const [group, ...attempts] = runtime.tasks.slice(known);
        await vi.waitFor(
          () => {
            for (const attempt of attempts)
              expect(existsSync(path.join(attempt.worktree!.path, "ran"))).toBe(true);
          },
          { timeout: 10_000 },
        );
        return group!;
      };
      const cancel = async (group: ChatBackgroundTask) =>
        JSON.parse(await runtime.cancelBackgroundTask(group.id, true)).cancelTask;
      const group = await start();
      let ended = 0;
      for (const attempt of runtime.tasks.slice(1)) void attempt.promise.then(() => (ended += 1));
      expect(await cancel(group)).toMatchObject({ abortedInFlight: true, settled: true });
      expect(ended).toBe(2);

      const slow = await start();
      const last = runtime.tasks.at(-1)!;
      const { promise } = last;
      let letGo = (): void => {};
      last.promise = new Promise((resolve) => (letGo = resolve)); // a run that does not hear that it is stopped
      const receipt = await cancel(slow);
      letGo();
      rmSync(path.join(bin, "model-waits"));
      await promise;
      expect(receipt).toMatchObject({ abortedInFlight: true, settled: false });
      expect(receipt.waitedMs).toBeGreaterThanOrEqual(1_400);
    });
  },
);
