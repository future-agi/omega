import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { PersonControl } from "./xdotool-input.js";

// Scripted display, not an X server: mapping the editor makes it active, and
// windowactivate moves the keyboard just as the desktop's command requests.
async function takeOverWhileEditorStarts() {
  let active = "1";
  const visible = new Set([active]);
  const commands: string[] = [];
  const exec: SandboxExec = async (command, args) => {
    commands.push([command, ...args].join(" "));
    let out = "";
    if (command === "xdotool") {
      if (args[0] === "getdisplaygeometry") out = "1280 800";
      if (args[0] === "getactivewindow") out = active;
      if (args[0] === "getwindowpid") out = args[1] === "1" ? "101" : "202";
      if (args[0] === "search" && args.includes("--onlyvisible")) out = [...visible].join("\n");
      if (args[0] === "windowactivate") active = args[1]!;
    }
    return { exitCode: 0, stdout: new TextEncoder().encode(out), stderr: "" };
  };
  const desktop = new SandboxComputerDesktop({
    apps: { editor: ["xedit"] }, exec,
    viewer: async () => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined })
  });
  const control = new PersonControl();
  guardInputWhilePersonInControl(desktop, control);
  await desktop.start();
  await desktop.openViewer!();
  const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(100);
  const taking = control.onControl("you");
  await vi.advanceTimersByTimeAsync(7_000);
  expect(await opening).toMatchObject({ reason: "person_in_control" });
  await taking;
  return { desktop, control, commands, active: () => active, map: () => { visible.add("9"); active = "9"; } };
}

describe("an editor that maps more than five seconds after Take over", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("returns the keyboard to the person's window if they haven't acted", async () => {
    const display = await takeOverWhileEditorStarts();
    try {
      display.map();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(display.active()).toBe("1");
    } finally {
      await display.desktop.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("delivers no key to a window mapped after Take over before the guard re-checks focus", async () => {
    const display = await takeOverWhileEditorStarts();
    try {
      // The editor maps and takes the keyboard; the person's first key comes before the guard's next poll. A viewer relays it as the
      // bridge does: the key goes to the display once the promise onPersonInput returned settles.
      display.map();
      const relayed = Promise.resolve(display.control.onPersonInput()).then(() => display.active());
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await relayed).toBe("1");
    } finally {
      await display.desktop.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["first input", "hand back", "desktop close"] as const)("issues no more focus commands after %s", async (end) => {
    const display = await takeOverWhileEditorStarts();
    try {
      if (end === "first input") await display.control.onPersonInput();
      if (end === "hand back") await display.control.onControl("agent");
      if (end === "desktop close") await display.desktop.stop();
      const count = display.commands.length;
      display.map();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(display.active()).toBe("9");
      expect(display.commands).toHaveLength(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (end !== "desktop close") await display.desktop.stop();
    }
  });
});
