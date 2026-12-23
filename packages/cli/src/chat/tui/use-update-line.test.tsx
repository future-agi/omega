import { Text } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { UpdateWatch } from "../update-watch.js";

const watch = vi.hoisted(() => ({
  lines: [] as string[],
  launch: undefined as string | undefined,
}));
vi.mock("../../chat-command/update-notice.js", () => ({
  takeLaunchLine: () => {
    const line = watch.launch;
    watch.launch = undefined;
    return line;
  },
  openChatUpdateWatch: async (): Promise<UpdateWatch> => ({
    poll: () => watch.lines.shift(),
    ready: () => "1.9.2",
  }),
}));
const { restartWaitsFor, restartWaitLine, useUpdateLine } = await import("./use-update-line.js");
type Activity = Parameters<typeof restartWaitsFor>[0];

const IDLE: Activity = { answering: false, tasks: 0, queued: 0, asking: false };
const READY = "Omega 1.9.2 is ready. Restart to use it: /restart";
const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  watch.lines = [];
  watch.launch = undefined;
});

function chat(first: Activity = IDLE, enabled = true) {
  const state = {
    activity: first,
    draft: "",
    said: [] as string[],
    restarts: 0,
    command: (_line: string): void => undefined,
  };
  function Probe({ activity }: { readonly activity: Activity }) {
    state.command = useUpdateLine({
      enabled,
      cwd: "/",
      env: {},
      activity,
      readDraft: () => state.draft,
      keepDraft: (text) => {
        state.draft = text;
      },
      say: (line) => {
        state.said.push(line);
      },
      restart: () => {
        state.restarts += 1;
      },
    }).command;
    return <Text>x</Text>;
  }
  const view = render(<Probe activity={first} />);
  return {
    state,
    set: (activity: Activity) => {
      view.rerender(<Probe activity={activity} />);
    },
    pass: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

describe("the update line in the full-screen chat", () => {
  it("waits for the end of the answer, of a question and of the typing", async () => {
    watch.lines = [READY];
    const c = chat({ ...IDLE, answering: true });
    await c.pass(10_000);
    expect(c.state.said).toEqual([]);
    c.set({ ...IDLE, asking: true });
    await c.pass(5_000);
    expect(c.state.said).toEqual([]);
    c.set(IDLE);
    for (const text of ["h", "he", "hel", "hell", "hello"]) {
      c.state.draft = text;
      await c.pass(1_000);
    }
    expect(c.state.said).toEqual([]);
    await c.pass(4_000);
    expect(c.state.said).toEqual([READY]);
    await c.pass(300_000);
    expect(c.state.said).toEqual([READY]);
  });

  it("shows the notice of the launch as a line of its own", async () => {
    watch.launch = "✓ omega updated itself";
    const c = chat();
    await c.pass(1_000);
    expect(c.state.said).toEqual(["✓ omega updated itself"]);
  });

  it("does nothing where nobody can type a command", async () => {
    watch.lines = [READY];
    const c = chat(IDLE, false);
    await c.pass(120_000);
    expect(c.state.said).toEqual([]);
  });
});

describe("/restart in the full-screen chat", () => {
  it("restarts at once when nothing runs", () => {
    const c = chat();
    c.state.command("/restart");
    expect(c.state.restarts).toBe(1);
  });

  it("waits for the answer, the tasks, the queue and the typing, and says so", async () => {
    const c = chat({ answering: true, tasks: 2, queued: 1, asking: false });
    c.state.command("/restart");
    expect(c.state.said).toEqual([
      "Omega will restart when this is done: the answer or command that is running, 2 tasks, 1 queued message. To stop waiting: /restart cancel",
    ]);
    await c.pass(60_000);
    c.set({ ...IDLE, tasks: 1 });
    await c.pass(60_000);
    expect(c.state.restarts).toBe(0);
    c.set(IDLE);
    c.state.draft = "typing";
    await c.pass(2_000);
    expect(c.state.restarts).toBe(0);
    await c.pass(4_000);
    expect(c.state.restarts).toBe(1);
    await c.pass(60_000);
    expect(c.state.restarts).toBe(1);
  });

  it("can be stopped while it waits", async () => {
    const c = chat({ ...IDLE, answering: true });
    c.state.command("/restart");
    c.state.command("/restart cancel");
    c.set(IDLE);
    await c.pass(60_000);
    expect(c.state.restarts).toBe(0);
    expect(c.state.said.at(-1)).toBe("Omega will not restart.");
    c.state.command("/restart cancel");
    expect(c.state.said.at(-1)).toBe("Omega was not waiting to restart.");
  });

  it("explains itself instead of restarting when it is asked for help", () => {
    const c = chat();
    for (const asked of ["/restart --help", "/restart -h", "/restart help"]) c.state.command(asked);
    expect(c.state.restarts).toBe(0);
    expect(c.state.draft).toBe("");
    expect(c.state.said).toHaveLength(3);
    expect(c.state.said[0]).toContain("starts Omega again on this chat");
  });

  it("typed in front of a message keeps the message", () => {
    const c = chat();
    c.state.command("/restart please look at\nthis");
    expect(c.state.draft).toBe("please look at\nthis");
    expect(c.state.restarts).toBe(1);
  });
});

it("names what a restart waits for", () => {
  expect(restartWaitsFor(IDLE)).toEqual([]);
  expect(restartWaitLine(restartWaitsFor({ ...IDLE, tasks: 1, asking: true }))).toBe(
    "Omega will restart when this is done: 1 task, the open question or menu. To stop waiting: /restart cancel",
  );
});
