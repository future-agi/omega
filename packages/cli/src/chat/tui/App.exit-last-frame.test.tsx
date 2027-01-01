/** The terminal is given back in `stop`, and the last frame stays in it: the chat and an empty line, no command list. */
import { render } from "ink-testing-library";
import { expect, it, vi } from "vitest";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { ChatApp } from "./App.js";
import { createScriptedController } from "./stories/story-helpers.js";

it.each(["/exit", "/quit", "Ctrl+C twice", "Ctrl+D"])(
  "%s leaves no command, no list, no hint and no message box behind",
  async (command) => {
    const status = {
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
    } as const;
    const atStop: string[] = [];
    const stop = (): void => void atStop.push(frame());
    const app = render(
      <ChatApp
        controller={createScriptedController({ stop })}
        initialStatus={status}
        columns={80}
        rows={30}
      />,
    );
    const frame = (): string => app.lastFrame() ?? "";
    await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
    if (command.startsWith("/")) {
      app.stdin.write(command);
      await vi.waitFor(() => expect(frame()).toMatch(new RegExp(`^[ ❯]*${command}`, "mu")));
      app.stdin.write("\r");
    } else if (command === "Ctrl+D") app.stdin.write("\x04");
    else {
      app.stdin.write("\x03");
      await vi.waitFor(() => expect(frame()).toContain("Ctrl+C again leaves"));
      app.stdin.write("\x03");
    }
    await vi.waitFor(() => expect(atStop).not.toEqual([]));
    expect(atStop[0]).toMatch(/^ *Omega in /u);
    expect(atStop[0]).not.toMatch(/Ask anything|❯|─|again leaves|asks first/u);
    expect(atStop[0]).not.toContain(command);
    app.unmount();
  },
);
