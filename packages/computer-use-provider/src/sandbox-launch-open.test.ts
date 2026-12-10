import { describe, expect, it } from "vitest";
import type { ToolExecutionContext } from "@omega/core";

import { COMPUTER_MAX_URL_CHARS, parseComputerAction } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { decideComputerAction } from "./policy.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";
import { describeComputerAction, describeComputerActionInFull, formatComputerUseEvent } from "./session-record.js";
import { createComputerUseTools } from "./tools.js";

type ExecResult = Awaited<ReturnType<SandboxExec>>;
interface ExecCall { readonly command: string; readonly args: readonly string[] }

function fakeExec(): { exec: SandboxExec; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const exec: SandboxExec = async (command, args) => {
    calls.push({ command, args: [...args] });
    if (command === "cat") return { exitCode: 0, stdout: TEST_PNG, stderr: "" } satisfies ExecResult;
    const stdout = command === "xdotool" && args[0] === "getdisplaygeometry" ? "1280 800\n" : "";
    return { exitCode: 0, stdout: new TextEncoder().encode(stdout), stderr: "" } satisfies ExecResult;
  };
  return { exec, calls };
}

const APPS = { terminal: ["xterm"], browser: ["firefox", "--private-window"], notes: ["gedit", "--new-document"] } as const;
const context = {} as ToolExecutionContext;

async function started(options: Partial<ConstructorParameters<typeof SandboxComputerDesktop>[0]> = {}) {
  const fake = fakeExec();
  const desktop = new SandboxComputerDesktop({ exec: fake.exec, ...options });
  await desktop.start();
  fake.calls.length = 0;
  return { desktop, fake };
}

function toolsFor(desktop: SandboxComputerDesktop, options: Parameters<typeof createComputerUseTools>[1] = {}, policy?: ConstructorParameters<typeof ComputerUseController>[0]["policy"]) {
  const controller = new ComputerUseController({ desktop, settleMs: 0, ...(policy !== undefined ? { policy } : {}) });
  const tools = createComputerUseTools(controller, options);
  return { controller, tools, tool: (name: string) => tools.find((candidate) => candidate.name === name)! };
}

describe("configurable sandbox apps", () => {
  it("launches a custom app with its argv", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    await desktop.perform({ type: "open_app", app: "notes" });
    expect(fake.calls).toEqual([{ command: "xdotool", args: ["exec", "gedit", "--new-document"] }]);
    expect(desktop.apps).toEqual(["terminal", "browser", "notes"]);
  });

  it("keeps the default apps when the option is absent", async () => {
    const { desktop } = await started();
    expect(desktop.apps).toEqual(["terminal", "editor", "calculator", "clock"]);
  });

  it("refuses an unknown id, naming the allowed ids, and runs nothing", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    await expect(desktop.perform({ type: "open_app", app: "editor" })).rejects.toThrow("'editor' is not an allowed app; allowed: terminal, browser, notes");
    expect(fake.calls).toEqual([]);
  });

  it("replaces the default set instead of adding to it", async () => {
    const { desktop, fake } = await started({ apps: { only: ["xclock"] } });
    await expect(desktop.perform({ type: "open_app", app: "terminal" })).rejects.toThrow("allowed: only");
    expect(fake.calls).toEqual([]);
  });

  it("lists the configured ids in the computer_open_app tool", async () => {
    const { desktop } = await started({ apps: APPS });
    const { tool } = toolsFor(desktop);
    expect(tool("computer_open_app").description).toContain("terminal, browser, notes");
    expect(tool("computer_open_app").inputSchema).toMatchObject({ properties: { app: { enum: ["terminal", "browser", "notes"] } } });
  });

  it.each([
    ["not an object", [] as unknown, "apps must be an object of app ids to argument vectors"],
    ["a long id", { ["a".repeat(33)]: ["x"] }, "an app id must be a short lowercase name"],
    ["an id with a slash", { "a/b": ["x"] }, "an app id must be a short lowercase name"],
    ["an uppercase id", { Term: ["x"] }, "an app id must be a short lowercase name"],
    ["an empty argv", { t: [] }, "an app's command must be a non-empty list of non-empty strings, run without a shell"],
    ["a string command", { t: "xterm -e sh" }, "an app's command must be a non-empty list of non-empty strings, run without a shell"],
    ["a non-string argument", { t: ["xterm", 3] }, "an app's command must be a non-empty list of non-empty strings, run without a shell"],
    ["an empty program", { t: [""] }, "an app's command must be a non-empty list of non-empty strings, run without a shell"],
    ["an option as the program", { t: ["--sync", "xterm"] }, "an app's command must be a non-empty list of non-empty strings, run without a shell"],
    ["a NUL byte", { t: ["xt\0erm"] }, "an app's command must be a non-empty list of non-empty strings, run without a shell"]
  ])("throws at construction for %s", (_name, apps, message) => {
    expect(() => new SandboxComputerDesktop({ exec: fakeExec().exec, apps: apps as never })).toThrow(message);
  });

  it("throws a fixed message that carries none of the rejected values", () => {
    expect(() => new SandboxComputerDesktop({ exec: fakeExec().exec, apps: { t: ["xterm", "SECRET-VALUE", 3 as never] } })).toThrow(/^(?!.*SECRET-VALUE)/);
  });

  it("is not changed by editing the caller's object after construction", async () => {
    const apps: Record<string, string[]> = { t: ["xterm"] };
    const { desktop, fake } = await started({ apps });
    apps.t![0] = "sh";
    apps.extra = ["sh"];
    await desktop.perform({ type: "open_app", app: "t" });
    expect(fake.calls).toEqual([{ command: "xdotool", args: ["exec", "xterm"] }]);
    expect(desktop.apps).toEqual(["t"]);
  });
});

describe("computer_open_url on a sandbox desktop", () => {
  it("passes an https URL as one argv element to the browser app", async () => {
    const { desktop, fake } = await started({ apps: APPS, browserApp: "browser" });
    await desktop.perform({ type: "open_url", url: "https://example.com/a%20path?q=1&r=2#frag" });
    expect(fake.calls).toEqual([{ command: "xdotool", args: ["exec", "firefox", "--private-window", "https://example.com/a%20path?q=1&r=2#frag"] }]);
  });

  it("uses an app with id 'browser' when browserApp is not set", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    await desktop.perform({ type: "open_url", url: "http://example.com/" });
    expect(fake.calls).toEqual([{ command: "xdotool", args: ["exec", "firefox", "--private-window", "http://example.com/"] }]);
  });

  it("keeps shell metacharacters inside the single URL element", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    await desktop.perform({ type: "open_url", url: "https://example.com/?a=$(id)&b=`id`;c=|d" });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.args).toHaveLength(4);
    expect(fake.calls[0]!.args[3]).toMatch(/^https:\/\/example\.com\/\?a=/);
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<b>x</b>",
    "ftp://example.com/",
    "about:blank",
    "https://user:pass@example.com/",
    "https://user@example.com/",
    "-- https://example.com/",
    " https://example.com/",
    "https://exa mple.com/",
    "https://example.com/\nsecond",
    "//example.com/",
    "example.com",
    "",
    "HTTPS:\\\\example.com"
  ])("refuses %j with the fixed error and runs nothing", async (url) => {
    const { desktop, fake } = await started({ apps: APPS });
    await expect(desktop.perform({ type: "open_url", url })).rejects.toThrow("url must be an http or https address without credentials");
    expect(fake.calls).toEqual([]);
  });

  it("refuses a URL that is not a string", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    await expect(desktop.perform({ type: "open_url", url: 5 as never })).rejects.toThrow("url must be an http or https address without credentials");
    expect(fake.calls).toEqual([]);
  });

  it("throws a fixed error naming the option when no browser app is configured", async () => {
    const { desktop, fake } = await started();
    await expect(desktop.perform({ type: "open_url", url: "https://example.com/" })).rejects.toThrow(
      "open_url needs a browser app: set the 'browserApp' option to the id of an app in 'apps'"
    );
    expect(fake.calls).toEqual([]);
  });

  it("throws at construction when browserApp names an app that is not configured, without repeating the id", () => {
    const build = () => new SandboxComputerDesktop({ exec: fakeExec().exec, apps: APPS, browserApp: "chrome" });
    expect(build).toThrow("browserApp must be one of the ids in apps");
    try { build(); } catch (error) { expect((error as Error).message).not.toContain("chrome"); }
    expect(() => new SandboxComputerDesktop({ exec: fakeExec().exec })).not.toThrow();
  });

  it("rejects a browserApp that is not a valid id at construction", () => {
    expect(() => new SandboxComputerDesktop({ exec: fakeExec().exec, browserApp: "A b" })).toThrow("browserApp must be the id of an app");
  });
});

describe("computer_open_url as a generic tool", () => {
  it("is registered by default after the other extended tools, and runs the browser", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const { tool, tools } = toolsFor(desktop);
    expect(tools.map((candidate) => candidate.name).at(-1)).toBe("computer_open_url");
    const result = await tool("computer_open_url").execute({ url: "https://example.com/" }, context);
    expect(result).toMatchObject({ ok: true, action: expect.stringContaining("open_url") });
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([{ command: "xdotool", args: ["exec", "firefox", "--private-window", "https://example.com/"] }]);
  });

  it("is hidden with extendedTools: false", async () => {
    const { desktop } = await started({ apps: APPS });
    const { tools, controller } = toolsFor(desktop, { extendedTools: false });
    expect(tools.map((candidate) => candidate.name)).not.toContain("computer_open_url");
    expect(controller.toolNames()).not.toContain("computer_open_url");
  });

  it("is not offered on a desktop that cannot open a URL", async () => {
    const { RecordingDesktop } = await import("./test-desktop.test-support.js");
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    expect(createComputerUseTools(controller).map((candidate) => candidate.name)).not.toContain("computer_open_url");
  });

  it("refuses a file: URL through the tool and runs nothing", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const { tool } = toolsFor(desktop);
    await expect(tool("computer_open_url").execute({ url: "file:///etc/passwd" }, context)).rejects.toThrow("url must be an http or https address without credentials");
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([]);
  });

  it("declares the same risk as computer_open_app", async () => {
    const { desktop } = await started({ apps: APPS });
    const { tool } = toolsFor(desktop);
    expect(tool("computer_open_url").annotations?.risk).toBe(tool("computer_open_app").annotations?.risk);
  });
});

describe("computer_open_url policy, approval and record", () => {
  it("asks the approver with the open_url action at the threshold", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const asked: unknown[] = [];
    const { tool } = toolsFor(desktop, {}, { approvalThreshold: "medium", approve: (request) => { asked.push(request.action); return false; } });
    await expect(tool("computer_open_url").execute({ url: "https://example.com/" }, context)).rejects.toThrow();
    expect(asked).toEqual([{ type: "open_url", url: "https://example.com/" }]);
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([]);
  });

  it("is refused by deniedActions: ['open_url']", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const { tool } = toolsFor(desktop, {}, { deniedActions: ["open_url"] });
    await expect(tool("computer_open_url").execute({ url: "https://example.com/" }, context)).rejects.toThrow("'open_url' actions are not allowed by this policy");
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([]);
  });

  it("is refused when allowedApps leaves the browser app out, and runs when it is in", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const blocked = toolsFor(desktop, {}, { allowedApps: ["terminal"], approvalThreshold: "never" });
    await expect(blocked.tool("computer_open_url").execute({ url: "https://example.com/" }, context)).rejects.toThrow("'browser' is not an allowed app; allowed: terminal");
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([]);
    const allowed = toolsFor(desktop, {}, { allowedApps: ["browser"], approvalThreshold: "never" });
    await allowed.tool("computer_open_url").execute({ url: "https://example.com/" }, context);
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toHaveLength(1);
  });

  it("records the action in the session record, and describes it without the query or fragment", async () => {
    const { desktop } = await started({ apps: APPS });
    const { tool, controller } = toolsFor(desktop);
    await tool("computer_open_url").execute({ url: "https://example.com/docs?token=SECRET#frag" }, context);
    const events = controller.record.events().filter((event) => event.kind === "action");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tool: "computer_open_url", action: { type: "open_url", url: "https://example.com/docs" } });
    expect(JSON.stringify(controller.record.events())).not.toContain("SECRET");
    expect(describeComputerAction({ type: "open_url", url: "https://example.com/docs?token=SECRET#frag" })).toBe("open_url https://example.com/docs?...");
    expect(formatComputerUseEvent(events[0]!)).not.toContain("SECRET");
    // An approval prompt shows the whole address.
    expect(describeComputerActionInFull({ type: "open_url", url: "https://example.com/docs?token=SECRET#frag" })).toBe("open_url https://example.com/docs?token=SECRET#frag");
  });

  it("records a refused URL as a refusal", async () => {
    const { desktop } = await started({ apps: APPS });
    const { tool, controller } = toolsFor(desktop);
    await expect(tool("computer_open_url").execute({ url: "javascript:alert(1)" }, context)).rejects.toThrow();
    expect(controller.record.events().some((event) => event.kind === "action")).toBe(false);
  });
});

describe("computer_open_url is offered only where it can work", () => {
  it("is not offered on a sandbox desktop whose apps have no browser", async () => {
    const { desktop } = await started();
    expect(desktop.supportsOpenUrl).toBe(false);
    const { tools, controller } = toolsFor(desktop);
    expect(tools.map((candidate) => candidate.name)).not.toContain("computer_open_url");
    expect(controller.toolNames()).not.toContain("computer_open_url");
  });

  it("is offered when the apps hold the browser app, under a custom browserApp too", async () => {
    const { desktop } = await started({ apps: { web: ["firefox"] }, browserApp: "web" });
    expect(desktop.supportsOpenUrl).toBe(true);
    expect(toolsFor(desktop).tools.map((candidate) => candidate.name)).toContain("computer_open_url");
  });

  it("refuses before approval on a desktop that does not carry out open_url", async () => {
    const { RecordingDesktop } = await import("./test-desktop.test-support.js");
    const asked: unknown[] = [];
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0, policy: { approvalThreshold: "low", approve: (request) => { asked.push(request.action); return true; } } });
    await expect(controller.perform({ type: "open_url", url: "https://example.com/" })).rejects.toThrow("this desktop cannot open a URL");
    expect(asked).toEqual([]);
  });

  it("keeps the fields of a sandbox desktop from being reassigned", async () => {
    const { desktop } = await started({ apps: APPS });
    for (const field of ["browserApp", "supportsOpenUrl", "apps"] as const) {
      expect(() => { (desktop as unknown as Record<string, unknown>)[field] = field === "apps" ? ["terminal"] : "terminal"; }).toThrow(TypeError);
    }
    expect(desktop.browserApp).toBe("browser");
  });
});

describe("computer_open_url under a policy written for open_app", () => {
  it("is refused by deniedActions: ['open_app']", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const { tool } = toolsFor(desktop, {}, { deniedActions: ["open_app"] });
    await expect(tool("computer_open_url").execute({ url: "https://example.com/" }, context)).rejects.toThrow("'open_app' actions are not allowed by this policy");
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([]);
  });

  it("asks when risk: { open_app: 'high' } sets a floor for open_app", async () => {
    const { desktop, fake } = await started({ apps: APPS });
    const asked: unknown[] = [];
    const { tool } = toolsFor(desktop, {}, { risk: { open_app: "high" }, approvalThreshold: "high", approve: (request) => { asked.push(request.action); return false; } });
    await expect(tool("computer_open_url").execute({ url: "https://example.com/" }, context)).rejects.toThrow();
    expect(asked).toEqual([{ type: "open_url", url: "https://example.com/" }]);
    expect(fake.calls.filter((call) => call.args[0] === "exec")).toEqual([]);
  });

  it("is refused under allowedApps when the desktop names no browser app, and runs with no list", () => {
    const action = { type: "open_url", url: "https://example.com/" } as const;
    const base = { action, takeoverActive: false, desktopApps: ["terminal"] };
    expect(decideComputerAction({ ...base, policy: { allowedApps: ["terminal"] } }).verdict).toBe("deny");
    expect(decideComputerAction({ ...base, policy: { allowedApps: [] }, desktopBrowserApp: "missing" }).verdict).toBe("deny");
    expect(decideComputerAction({ ...base, policy: {} }).verdict).toBe("allow");
  });
});

describe("the address check and the app list copy", () => {
  it("checks the length of the normalized address, not of the input", () => {
    const url = `https://example.com/${"\u00e9".repeat(1000)}`;
    expect(url.length).toBeLessThan(COMPUTER_MAX_URL_CHARS);
    expect(() => parseComputerAction({ type: "open_url", url }, { width: 1280, height: 800 })).toThrow("url must be an http or https address without credentials");
  });

  it.each([
    ["a hole after the program", () => ({ t: ["xterm", , "x"] as unknown as string[] })],
    ["a leading hole", () => ({ t: [, "x"] as unknown as string[] })],
    ["a trailing hole", () => ({ t: ["xterm", ,] as unknown as string[] })]
  ])("throws the fixed message for %s in a command", (_name, make) => {
    expect(() => new SandboxComputerDesktop({ exec: fakeExec().exec, apps: make() })).toThrow("an app's command must be a non-empty list of non-empty strings");
  });

  it("reads each element of a command once", () => {
    let reads = 0;
    const command = new Proxy(["xterm"], { get: (target, key, receiver) => { if (key === "0") { reads += 1; return reads === 1 ? "xterm" : "-bad"; } return Reflect.get(target, key, receiver); } });
    const desktop = new SandboxComputerDesktop({ exec: fakeExec().exec, apps: { t: command } });
    expect(reads).toBe(1);
    expect(desktop.apps).toEqual(["t"]);
  });
});
