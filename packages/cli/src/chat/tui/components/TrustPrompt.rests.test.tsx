/** The question about a folder waits for a person: nothing of the screen is written meanwhile, and all of it with the next key. */
import { EventEmitter } from "node:events";
import { afterAll, expect, it, vi } from "vitest";

/** Ink draws nothing when it believes that it runs in CI, which it asks once, when it is loaded. */
const saved = vi.hoisted(() => {
  const before = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return before;
});

import { Box, render } from "ink";
import { buildTrustCeremony } from "../../directory-trust.js";
import { defaultTuiTheme } from "../theme.js";
import { TrustPrompt } from "./TrustPrompt.js";

afterAll(() => {
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

class Screen extends EventEmitter {
  readonly isTTY = true;
  readonly columns = 80;
  readonly rows = 24;
  written = "";
  write = (text: string): boolean => {
    this.written += text;
    return true;
  };
}
class Keys extends EventEmitter {
  readonly isTTY = true;
  private waiting: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const text = this.waiting;
    this.waiting = null;
    return text;
  }
  type(text: string): void {
    this.waiting = text;
    this.emit("readable");
  }
}
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it("writes nothing while it rests, and the whole screen with a key", async () => {
  const [stdout, stdin] = [new Screen(), new Keys()];
  const app = render(
    <Box height={24} flexDirection="column">
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={buildTrustCeremony({ workspaceRoot: "/work/shop", homeDir: "/home/dev" })}
        inventory={{ directory: "/work/shop", total: 0, groups: [], providers: [] }}
        columns={80}
        rows={24}
        reach="asks"
        opensOn="trusted"
        keepsAnswer
        onDecide={() => {}}
      />
    </Box>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  try {
    await vi.waitFor(() => expect(stdout.written).toContain("Do you trust the folder shop?"));
    await pause(1_500);
    stdout.written = "";
    await pause(2_500);
    expect(stdout.written).toBe("");
    // What another program has drawn over it is gone with the first key.
    stdin.type("\u001b[B");
    await vi.waitFor(() => expect(stdout.written).toContain("Do you trust the folder shop?"));
  } finally {
    app.unmount();
  }
}, 15_000);
