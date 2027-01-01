/** What the program holds after a long run of steps, such as a team of agents leaves behind, with every step open. */
import { EventEmitter } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { render } from "ink";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const STATUS: TuiStatus = {
  model: "sim-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class Out extends EventEmitter {
  readonly isTTY = true;
  readonly columns = 160;
  readonly rows = 45;
  written = "";
  write = (chunk: string): boolean => {
    this.written = (this.written + chunk).slice(-200_000);
    return true;
  };
}
class In extends EventEmitter {
  readonly isTTY = true;
  private readonly waiting: string[] = [];
  setEncoding() {
    return this;
  }
  setRawMode() {
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  read = (): string | null => this.waiting.shift() ?? null;
  type(data: string): void {
    this.waiting.push(data);
    this.emit("readable");
  }
}

it("is not much more than before it, also after three of them", async () => {
  setFlagsFromString("--expose_gc");
  const collect = runInNewContext("gc") as () => void;
  const heldMb = async (): Promise<number> => {
    for (let round = 0; round < 3; round += 1) {
      collect();
      await pause(30);
    }
    return process.memoryUsage().heapUsed / 1_048_576;
  };
  const [stdout, stdin] = [new Out(), new In()];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(given) {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval() {},
  };
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={160}
      rows={45}
      fullscreen
      env={{ OMEGA_TUI_FULLSCREEN_MOUSE: "0" }}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  cleanups.push(() => app.unmount());
  await vi.waitFor(() => expect(stdout.written).toContain("Ask anything"), {
    timeout: 10_000,
  });
  stdin.type("/verbose on");
  await pause(200);
  stdin.type("\r");
  await pause(500);
  const before = await heldMb();
  const after: number[] = [];
  for (let run = 1; run <= 3; run += 1) {
    handlers!.onStatus({ busy: true, statusLabel: "working" });
    for (let step = 0; step < 400; step += 1) {
      handlers!.onTool({
        id: `run-${run}-step-${step}`,
        name: "file_read",
        state: "ok",
        detail: `src/part-${step}.ts`,
        output: Array.from(
          { length: 80 },
          (_, line) => `const value_${run}_${step}_${line} = await compute(${line});`,
        ).join("\n"),
      });
      if (step % 50 === 0) await pause(1);
    }
    handlers!.onMessage({ id: `a-final-${run}`, role: "assistant", text: `Run ${run} is over.` });
    handlers!.onStreamEnd();
    handlers!.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(stdout.written).toContain(`Run ${run} is over.`), {
      timeout: 60_000,
    });
    await pause(400);
    after.push(Math.round((await heldMb()) - before));
  }
  console.log("HELD MB more than before, after each run:", after.join(" "));
  // The texts of the steps themselves are about 6 MB a run.
  expect(Math.max(...after)).toBeLessThan(50);
}, 240_000);
