import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import { createComputerUseAgent } from "./agent.js";
import { OPEN_APP_SCRIPT, openableApps, openDesktopApp, windowWaitMs } from "./app-start.js";
import type { CommandRunner } from "./command-runner.js";
import { ComputerUseController } from "./controller.js";
import type { ComputerDesktopError } from "./desktop-error.js";
import type { ComputerDesktop } from "./desktop.js";
import { startKeepingFocus } from "./desktop-state.js";
import { DockerDesktop } from "./docker-desktop.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { formatComputerUseEvent } from "./session-record.js";
import { isAppLookup, openedApp, RecordingDesktop, TEST_PNG } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";
import { PersonControl } from "./xdotool-input.js";

const text = (value: string) => new TextEncoder().encode(value);
const context = {} as ToolExecutionContext;
const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error as ComputerDesktopError,
  );

const roots: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0))
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* it ended on its own */
    }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Runs the real start script with an `xdotool` stand-in whose windows are the lines of `$ROOT/windows` (`ID` or `ID PID`).
 * `program` is a shell program that may add its own; it finds the folder in `$ROOT`.
 */
async function open(
  program: string | undefined,
  options: { readonly waitMs?: number; readonly before?: string } = {},
): Promise<{ readonly said: string; readonly ms: number }> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-app-start-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const make = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  writeFileSync(path.join(root, "windows"), options.before ?? "");
  make(
    "xdotool",
    [
      'if [ "$1" = search ]; then [ -s "$ROOT/windows" ] || exit 1; cut -d\' \' -f1 "$ROOT/windows"; exit 0; fi',
      'owner=$(sed -n "s/^$2 //p" "$ROOT/windows"); [ -n "$owner" ] || { echo \'no pid\' >&2; exit 1; }; echo "$owner"',
    ].join("\n"),
  );
  if (program !== undefined) make("the-app", `echo $$ > "$ROOT/pid"\n${program}`);
  const started = performance.now();
  const said = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      "sh",
      [
        "-c",
        OPEN_APP_SCRIPT,
        "omega-open-app",
        String(options.waitMs ?? 800),
        "xdotool",
        "the-app",
        "an argument",
      ],
      {
        env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, ROOT: root },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });
  const ms = performance.now() - started;
  if (program !== undefined) pids.push(Number(readFileSync(path.join(root, "pid"), "utf8")));
  return { said, ms };
}

// The script reads /proc, as every desktop it runs in has.
describe.skipIf(process.platform !== "linux")("the app start script", () => {
  it("says a program that does not exist is missing, at once", async () => {
    const run = await open(undefined, { waitMs: 5_000 });
    expect(run.said).toBe("#omega-app missing\n");
    expect(run.ms).toBeLessThan(3_000);
  });

  it("says a window came as soon as it is there, and passes the arguments on", async () => {
    const run = await open(
      '[ "$1" = \'an argument\' ] && echo 7 >> "$ROOT/windows"; exec sleep 30',
      { waitMs: 10_000, before: "5\n6\n" },
    );
    expect(run.said).toBe("#omega-app window\n");
    expect(run.ms).toBeLessThan(5_000);
  });

  it("does not take a window that was there before for the app's", async () => {
    expect((await open("exec sleep 30", { before: "5\n6\n" })).said).toBe("#omega-app running\n");
  });

  it("says a program that ends with an error failed, with its status, right away or a moment later", async () => {
    const atOnce = await open("exit 3", { waitMs: 10_000 });
    expect(atOnce.said).toBe("#omega-app failed 3\n");
    expect(atOnce.ms).toBeLessThan(5_000);
    expect((await open("sleep 0.4; kill -SEGV $$", { waitMs: 10_000 })).said).toBe(
      "#omega-app failed 139\n",
    );
  });

  it("does not take another program's late window for one of an app that is about to fail", async () => {
    // Window 9 names this test's own process, which was not started by the script.
    expect(
      (
        await open(`echo '9 ${process.pid}' >> "$ROOT/windows"; sleep 0.5; exit 4`, {
          waitMs: 10_000,
        })
      ).said,
    ).toBe("#omega-app failed 4\n");
  });

  it("says a program that lives with no window is running, once the wait is over", async () => {
    const run = await open("exec sleep 30", { waitMs: 500 });
    expect(run.said).toBe("#omega-app running\n");
    expect(run.ms).toBeGreaterThan(400);
  });

  it("says a launcher that ended is running while what it started lives", async () => {
    expect((await open("sleep 30 & exit 0")).said).toBe("#omega-app running\n");
    expect((await open("sleep 30 & exit 1")).said).toBe("#omega-app running\n");
  });

  it("says a program that handed over and ended without an error ended, and sees the window the running copy opens", async () => {
    expect((await open("exit 0")).said).toBe("#omega-app ended\n");
    expect(
      (
        await open(`(sleep 0.3; echo '9 ${process.pid}' >> "$ROOT/windows") & exit 0`, {
          waitMs: 10_000,
        })
      ).said,
    ).toBe("#omega-app window\n");
  });
});

describe("what a start says", () => {
  const start = (printed: string, openable: readonly string[] = ["editor", "clock"]) =>
    openDesktopApp("editor", ["/opt/apps/xedit", "notes.txt"], {
      shell: async () => text(printed),
      xdotool: "xdotool",
      waitMs: 0,
      listed: true,
      openable: async () => openable,
    });

  it("says nothing more when a window opened", async () => {
    expect(await start("#omega-app window\n")).toBeUndefined();
  });

  it("notes a start with no window yet", async () => {
    expect(await start("#omega-app running\n")).toBe(
      "'editor' started, no window yet. Look at the screen again in a moment.",
    );
    expect(await start("#omega-app ended\n")).toMatch(
      /^'editor' started, no window yet: it ended by itself without an error, so a copy that was already running may have taken over/,
    );
  });

  it("fails with the program and the apps that can be opened when it is not installed or ended with an error", async () => {
    expect(await caught(start("#omega-app missing\n"))).toMatchObject({
      name: "ComputerDesktopError",
      reason: "app_not_installed",
      message:
        "'editor' was not opened: its program 'xedit' is not installed in this desktop. Apps that can be opened here: clock.",
    });
    expect(await caught(start("#omega-app failed 3\n"))).toMatchObject({
      reason: "app_start_failed",
      message:
        "'editor' did not open: its program 'xedit' ended with exit status 3 before it showed a window. Apps that can be opened here: clock.",
    });
    expect((await caught(start("#omega-app missing\n", [])))?.message).toMatch(
      /No other app of this desktop can be opened\.$/,
    );
  });

  it("fails when the command that starts the app fails", async () => {
    const lost = new Error("the desktop is gone");
    const opened = openDesktopApp("editor", ["xedit"], {
      shell: async () => {
        throw lost;
      },
      xdotool: "xdotool",
      waitMs: 0,
      listed: true,
      openable: async () => ["editor"],
    });
    expect(await caught(opened)).toBe(lost);
  });

  it("is no failure when an executor drops the answer, and says so", async () => {
    expect(await start("")).toBe(
      "'editor' started, but the desktop did not say whether a window opened. Look at the screen.",
    );
  });

  it("waits 3 s, 1 s while a person can take over, and at most half of the caller's own command deadline", () => {
    expect([
      windowWaitMs(undefined, false),
      windowWaitMs(undefined, true),
      windowWaitMs(500, false),
      windowWaitMs(60_000, true),
    ]).toEqual([3_000, 1_000, 250, 1_000]);
  });
});

describe("which apps a desktop can open", () => {
  const commands: [string, readonly string[]][] = [
    ["terminal", ["xterm"]],
    ["editor", ["xedit"]],
  ];

  it("keeps the apps whose program is there", async () => {
    expect(
      await openableApps(commands, async () => text("#omega-program no\n#omega-program yes\n")),
    ).toEqual(["editor"]);
  });

  it("knows nothing when the answer is not one per app, or the command fails", async () => {
    expect(await openableApps(commands, async () => text(""))).toBeUndefined();
    expect(await openableApps(commands, async () => text("#omega-program yes\n"))).toBeUndefined();
    expect(
      await openableApps(commands, async () => {
        throw new Error("no sh");
      }),
    ).toBeUndefined();
  });
});

const APPS = { terminal: ["xterm"], editor: ["xedit"], browser: ["firefox"] } as const;

/** A desktop of either kind that has the programs in `installed` and answers a start with `outcome`. */
function desktopWith(
  kind: "docker" | "sandbox",
  installed: Set<string>,
  outcome: { said: string; after?: Promise<void> } = { said: "window" },
  limit?: { readonly ms: number; readonly startTakes: number; readonly given: [string, number][] },
): ComputerDesktop {
  /** Notes the deadline a command got, and says whether it ran out of time: only the app start takes long. */
  const late = (argv: readonly string[], timeoutMs = 0): boolean => {
    const kindOf =
      openedApp(argv) !== undefined ? "start" : isAppLookup(argv) ? "look-up" : "input";
    limit?.given.push([kindOf, timeoutMs]);
    return limit !== undefined && kindOf === "start" && timeoutMs < limit.startTakes;
  };
  const answer = (argv: readonly string[]): string => {
    if (isAppLookup(argv))
      return argv
        .slice(argv.indexOf("omega-programs") + 1)
        .map((program) => `#omega-program ${installed.has(program) ? "yes" : "no"}\n`)
        .join("");
    const app = openedApp(argv);
    if (app !== undefined)
      return `#omega-app ${installed.has(app[0]!) ? outcome.said : "missing"}\n`;
    return argv.includes("getdisplaygeometry") ? "1280 800\n" : "";
  };
  if (kind === "docker") {
    const runner: CommandRunner = async (argv, options) => {
      if (openedApp(argv) !== undefined) await outcome.after;
      return {
        code: 0,
        stdout: argv.includes("scrot") ? TEST_PNG : text(answer(argv)),
        stderr: "",
        timedOut: late(argv, options?.timeoutMs),
      };
    };
    return new DockerDesktop({
      name: "app-start",
      runner,
      readyPollMs: 1,
      apps: APPS,
      inputSession: false,
      ...(limit === undefined ? {} : { commandTimeoutMs: limit.ms }),
    });
  }
  const exec: SandboxExec = async (command, args, options) => {
    if (openedApp(args) !== undefined) await outcome.after;
    if (late(args, options?.timeoutMs)) throw new Error("out of time");
    return {
      exitCode: 0,
      stdout: command === "cat" ? TEST_PNG : text(answer(args)),
      stderr: "",
    };
  };
  return new SandboxComputerDesktop({
    exec,
    apps: APPS,
    ...(limit === undefined ? {} : { timeoutMs: limit.ms }),
  });
}

describe.each(["docker", "sandbox"] as const)("opening an app on a %s desktop", (kind) => {
  function toolsFor(desktop: ComputerDesktop) {
    const controller = new ComputerUseController({
      desktop,
      settleMs: 0,
      screenshotAfterAction: false,
    });
    const tools = createComputerUseTools(controller);
    const open = tools.find((tool) => tool.name === "computer_open_app")!;
    return {
      controller,
      tools,
      open,
      choices: () => (open.inputSchema.properties as { app: JsonObject }).app,
    };
  }

  it("gives the model only the apps whose program is there, also with tools built before the start", async () => {
    const desktop = desktopWith(kind, new Set(["xterm"]));
    const { open, choices } = toolsFor(desktop);
    expect(choices()).toEqual({ type: "string", enum: ["terminal", "editor", "browser"] });
    await desktop.start();
    // No list in the schema: it would name the missing programs, or refuse one that is installed later.
    expect(choices()).toEqual({ type: "string" });
    expect(open.description).toBe(
      "Start one of the desktop's allowed apps by id: terminal. Take a screenshot afterwards to find its window.",
    );
    expect(desktop.apps).toEqual(["terminal", "editor", "browser"]);
  });

  it("sends the model that list when the agent was built before the desktop started", async () => {
    const model = scriptedModel({
      id: "scripted",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: ["Done."],
    });
    const agent = createComputerUseAgent({
      model: model.id,
      desktop: desktopWith(kind, new Set(["xterm"])),
      settleMs: 0,
    });
    try {
      await agent.run("Do nothing.", { providers: [model] });
      const sent = model.requests[0]!.tools?.find((tool) => tool.name === "computer_open_app");
      expect(sent?.description).toContain("allowed apps by id: terminal. Take");
      expect(JSON.stringify(sent?.inputSchema.properties)).not.toMatch(/editor|browser/);
    } finally {
      await agent.close();
    }
  });

  it("lets an agent open a program that was installed after the start, and lists it from then on", async () => {
    const installed = new Set(["xterm"]);
    const desktop = desktopWith(kind, installed);
    await desktop.start();
    const model = scriptedModel({
      id: "scripted",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        ...["editor", "nosuch", "editor"].map((app, index) => ({
          toolCalls: [{ id: `c${index}`, name: "computer_open_app", arguments: { app } }],
        })),
        "Done.",
      ],
    });
    const agent = createComputerUseAgent({ model: model.id, desktop, settleMs: 0 });
    try {
      installed.add("xedit");
      const result = await agent.run("Open the editor.", { providers: [model] });
      expect(result.toolResults.map((one) => one.ok)).toEqual([true, false, true]);
      // An app the desktop was not given is refused as before, and recorded.
      expect(result.toolResults[1]!.error).toContain("nosuch");
      expect(agent.record.events().map((event) => event.kind)).toContain("action.refused");
      const lists = model.requests.map(
        (request) =>
          request.tools
            ?.find((tool) => tool.name === "computer_open_app")
            ?.description.split(". ")[0],
      );
      expect(lists[0]).toMatch(/by id: terminal$/);
      expect(lists[1]).toMatch(/by id: terminal, editor$/);
    } finally {
      await agent.close();
    }
  });

  it("says that none can be opened, with no empty list in the schema, when no program is there", async () => {
    const desktop = desktopWith(kind, new Set());
    await desktop.start();
    const { open, tools } = toolsFor(desktop);
    expect(open.description).toContain("None can be opened here");
    expect(open.inputSchema.properties).toEqual({ app: { type: "string" } });
    expect(tools).toHaveLength(desktop.supportsOpenUrl === true ? 13 : 12);
  });

  it("refuses a missing program by name, records it as failed, and opens it once it is installed", async () => {
    const installed = new Set(["xterm"]);
    const desktop = desktopWith(kind, installed);
    const { open, controller } = toolsFor(desktop);
    await desktop.start();
    expect(
      await caught(open.execute({ app: "editor" }, context) as Promise<unknown>),
    ).toMatchObject({
      reason: "app_not_installed",
      message: expect.stringContaining("'xedit'") as unknown,
    });
    expect(controller.record.events().at(-1)).toMatchObject({
      kind: "action.failed",
      action: { type: "open_app", app: "editor" },
    });
    installed.add("xedit");
    expect(await open.execute({ app: "editor" }, context)).toMatchObject({ ok: true });
    expect(desktop.openableApps).toEqual(["terminal", "editor"]);
  });

  it("gives the look for a window its own time on top of a short command limit, and keeps the limit for everything else", async () => {
    const limit = { ms: 300, startTakes: 450, given: [] as [string, number][] };
    const desktop = desktopWith(kind, new Set(["xterm"]), { said: "running" }, limit);
    await desktop.start();
    limit.given.length = 0;
    await desktop.perform({ type: "open_app", app: "terminal" });
    await caught(desktop.perform({ type: "open_app", app: "editor" }));
    await desktop.perform({ type: "key", keys: "Return" });
    expect(limit.given).toEqual([
      ["start", 3_300],
      ["start", 3_300],
      // A look-up that runs out of time removes a Docker desktop; a sandbox desktop only lists every app then.
      ["look-up", kind === "docker" ? 3_300 : 300],
      ["input", 300],
    ]);
    expect(desktop.isRunning()).toBe(true);
  });

  it("never gives a start more time than a timer holds, also when the caller's own limit is that long", async () => {
    const longest = 2_147_483_647;
    const limit = { ms: longest, startTakes: 450, given: [] as [string, number][] };
    const desktop = desktopWith(kind, new Set(["xterm"]), { said: "running" }, limit);
    await desktop.start();
    limit.given.length = 0;
    await desktop.perform({ type: "open_app", app: "terminal" });
    await desktop.perform({ type: "key", keys: "Return" });
    expect(limit.given).toEqual([
      ["start", longest],
      ["input", longest],
    ]);
  });

  it("does not sit out the look when the action is cancelled or the desktop stops: a start that ends in time gives its answer, any other fails", async () => {
    const outcome = { said: "running", after: Promise.resolve() };
    const desktop = desktopWith(kind, new Set(["xterm"]), outcome);
    await desktop.start();
    const open = async (cancel: (action: AbortController) => unknown) => {
      const notes: string[] = [];
      const action = new AbortController();
      const started = performance.now();
      const opened = caught(
        desktop.perform(
          { type: "open_app", app: "terminal" },
          { signal: action.signal, onNote: (note) => notes.push(note) },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const cancelled = cancel(action);
      const error = await opened;
      await cancelled;
      return { error, notes, ms: performance.now() - started };
    };
    outcome.after = new Promise((resolve) => setTimeout(resolve, 100));
    const inTime = await open((action) => action.abort());
    expect(inTime.error).toBeUndefined();
    expect(inTime.notes[0]).toMatch(/started, no window yet/);
    outcome.after = new Promise(() => undefined);
    for (const [cancel, reason] of [
      [(action: AbortController) => action.abort(new Error("enough")), "enough"],
      [() => desktop.stop(), "the desktop is stopping"],
    ] as const) {
      const run = await open(cancel);
      expect(run.error).toMatchObject({
        message:
          "'terminal' was being started when the action was cancelled, and the desktop has not said whether it opened. Look at the screen.",
        cause: { message: reason },
      });
      expect(run.notes).toEqual([]);
      expect(run.ms).toBeLessThan(2_000);
    }
  });

  it("records a missing program as failed when the action is cancelled before a slow desktop says so", async () => {
    const outcome = { said: "window", after: Promise.resolve() };
    const desktop = desktopWith(kind, new Set(["xterm"]), outcome);
    const { controller } = toolsFor(desktop);
    await controller.start();
    outcome.after = new Promise((resolve) => setTimeout(resolve, 900));
    const action = new AbortController();
    setTimeout(() => action.abort(), 20);
    const error = await caught(
      controller.perform({ type: "open_app", app: "editor" }, { signal: action.signal }),
    );
    expect(error?.message).toMatch(/^'editor' was being started when the action was cancelled/);
    expect(controller.record.events().at(-1)).toMatchObject({
      kind: "action.failed",
      detail: error?.message,
    });
  });

  it("looks the programs up again after a start that failed", async () => {
    const installed = new Set(["xterm", "xedit"]);
    const desktop = desktopWith(kind, installed);
    await desktop.start();
    installed.delete("xedit");
    const error = await caught(desktop.perform({ type: "open_app", app: "editor" }));
    expect(error?.message).toContain("Apps that can be opened here: terminal.");
    expect(desktop.openableApps).toEqual(["terminal"]);
  });

  it("tells the model and the record that a slow app has no window yet, and says nothing of it when the window is there", async () => {
    const outcome = { said: "running" };
    const desktop = desktopWith(kind, new Set(["xterm"]), outcome);
    const { open, controller } = toolsFor(desktop);
    const slow = (await open.execute({ app: "terminal" }, context)) as JsonObject;
    expect(slow).toMatchObject({
      ok: true,
      note: "'terminal' started, no window yet. Look at the screen again in a moment.",
    });
    expect(formatComputerUseEvent(controller.record.events().at(-1)!)).toContain(
      "('terminal' started, no window yet.",
    );
    outcome.said = "window";
    expect(await open.execute({ app: "terminal" }, context)).not.toHaveProperty("note");
    outcome.said = "failed 1";
    expect(
      await caught(open.execute({ app: "terminal" }, context) as Promise<unknown>),
    ).toMatchObject({ reason: "app_start_failed" });
  });
});

it("offers computer_open_url with the browser's program missing, says so, and opens the address once it is installed", async () => {
  const installed = new Set(["xterm"]);
  const desktop = desktopWith("sandbox", installed);
  await desktop.start();
  const tools = createComputerUseTools(
    new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false }),
  );
  const openUrl = tools.find((tool) => tool.name === "computer_open_url")!;
  const url = "https://example.com/";
  expect(openUrl.description).toContain("the browser's program is not installed in this desktop");
  expect(await caught(openUrl.execute({ url }, context) as Promise<unknown>)).toMatchObject({
    reason: "app_not_installed",
  });
  installed.add("firefox");
  expect(await openUrl.execute({ url }, context)).toMatchObject({ ok: true });
  expect(openUrl.description).toMatch(/Take a screenshot afterwards to see the page\.$/);
});

it.each([
  ["a function that says who has control", () => false],
  ["the control a viewer reports to", new PersonControl()],
])(
  "keeps the note of a start on a desktop a person can take over, with %s",
  async (_name, control) => {
    const desktop = desktopWith("sandbox", new Set(["xterm"]), {
      said: "running",
    }) as SandboxComputerDesktop;
    guardInputWhilePersonInControl(desktop, control);
    await desktop.start();
    const notes: string[] = [];
    await desktop.perform(
      { type: "open_app", app: "terminal" },
      { onNote: (note) => notes.push(note) },
    );
    expect(notes).toHaveLength(1);
    // This stand-in's screen is no picture, so the capture after the start fails; the start and its note came before it.
    await desktop
      .performAndCapture(
        { type: "open_app", app: "terminal" },
        { onNote: (note) => notes.push(note) },
      )
      .catch(() => undefined);
    expect(notes).toHaveLength(2);
  },
);

it("gives a start a Take over stopped the refusal every other action gets", async () => {
  const outcome = { said: "running", after: Promise.resolve() };
  const desktop = desktopWith("sandbox", new Set(["xterm"]), outcome) as SandboxComputerDesktop;
  const control = new PersonControl();
  guardInputWhilePersonInControl(desktop, control);
  await desktop.start();
  outcome.after = new Promise(() => undefined);
  const opened = caught(desktop.perform({ type: "open_app", app: "terminal" }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await control.onControl("you");
  expect(await opened).toMatchObject({ reason: "person_in_control" });
});

it("waits for a start cancelled while a viewer is open, then rejects with the cancel's own reason", async () => {
  const cancel = new AbortController();
  const reason = new Error("enough");
  let started = false;
  const start = async () => {
    setTimeout(() => cancel.abort(reason), 20);
    await new Promise((resolve) => setTimeout(resolve, 300));
    started = true;
  };
  const error = await caught(
    startKeepingFocus(
      { active: async () => "1", start, restore: async () => undefined },
      cancel.signal,
    ),
  );
  expect(error).toBe(reason);
  expect(started).toBe(true);
});

it.each(["docker", "sandbox"] as const)(
  "waits for the answer of a start cancelled while a viewer is open on a %s desktop",
  async (kind) => {
    const outcome = { said: "window", after: Promise.resolve() };
    const desktop = desktopWith(kind, new Set(["xterm"]), outcome);
    if (desktop instanceof SandboxComputerDesktop)
      guardInputWhilePersonInControl(desktop, new PersonControl());
    await desktop.start();
    // What an open viewer sets; opening one needs a real display.
    const { instance } = desktop as unknown as { instance?: number };
    Object.assign(
      desktop,
      kind === "docker" ? { viewerInstance: instance } : { viewerSlotTaken: true },
    );
    outcome.after = new Promise((resolve) => setTimeout(resolve, 900));
    const action = new AbortController();
    setTimeout(() => action.abort(new Error("enough")), 20);
    const error = await caught(
      desktop.perform({ type: "open_app", app: "editor" }, { signal: action.signal }),
    );
    expect(error).toMatchObject({ reason: "app_not_installed" });
  },
);

it("counts a start's own wait for a window in the time a Take over waits for that start", async () => {
  const started = performance.now();
  await startKeepingFocus(
    {
      active: async () => "1",
      start: () => new Promise((resolve) => setTimeout(resolve, 1_000)),
      restore: async () => undefined,
    },
    new AbortController().signal,
  );
  expect(performance.now() - started).toBeLessThan(2_600);
});

it("lists every app of a desktop that does not say which it can open", () => {
  const controller = new ComputerUseController({
    desktop: new RecordingDesktop(["terminal", "editor"]),
  });
  expect(controller.openableApps).toEqual(["terminal", "editor"]);
});
