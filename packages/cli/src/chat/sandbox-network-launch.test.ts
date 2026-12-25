import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { startStartupProgress, stopStartupProgress } from "../startup-progress.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import {
  parseManagedSettingsObject,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";

vi.setConfig({ testTimeout: 30_000 }); // whole chat starts

const runChatTui = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("./tui/entry.js", async (load) => ({ ...(await load<object>()), runChatTui }));

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "omega-sandbox-network-"));
  mkdirSync(path.join(dir, ".omega"));
  env = { PATH: process.env.PATH ?? "", HOME: dir, OMEGA_HOME: path.join(dir, ".omega") };
  setManagedSettingsSystemPathForTests(path.join(dir, "no-managed-settings.json"));
  writeFileSync(
    path.join(dir, ".omega", "permission-profiles.json"),
    JSON.stringify({
      profiles: {
        listed: { mode: "default", sandboxNetwork: "allowlist" },
        hosts: { mode: "default", egressAllowlist: ["example.com"] },
      },
    }),
  );
});

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const evaluate = (args: readonly string[], extra: NodeJS.ProcessEnv = {}) =>
  evaluateChatManagedLaunchPolicy({ args, workspaceRoot: dir, env: { ...env, ...extra } });

describe("the sandbox network and its host list, before anything starts", () => {
  const PAIR = "Sandbox egressAllowlist applies only with network 'egress'.";
  const NO_HOSTS =
    "Sandbox network 'egress' needs a non-empty egressAllowlist; 'egress' never means unrestricted network.";
  const ADD = "Add --sandbox-egress-allowlist <host,host>, or use --sandbox-network off or full.";

  it.each<[string, string[], NodeJS.ProcessEnv, string]>([
    ["the flag alone", ["--sandbox-network", "allowlist"], {}, `${NO_HOSTS} ${ADD}`],
    ["the variable alone", [], { OMEGA_SANDBOX_NETWORK: "egress" }, `${NO_HOSTS} ${ADD}`],
    ["a profile alone", ["--permission-profile", "listed"], {}, `${NO_HOSTS} ${ADD}`],
    [
      "a list with a full network",
      ["--sandbox-egress-allowlist", "example.com"],
      {},
      `${PAIR} It is the list of hosts in --sandbox-egress-allowlist. Use --sandbox-network allowlist, or remove the list.`,
    ],
    [
      "a list in the variable",
      [],
      { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "example.com" },
      `${PAIR} It is the list of hosts in OMEGA_SANDBOX_EGRESS_ALLOWLIST. Use`,
    ],
    [
      "a list in a profile",
      ["--permission-profile", "hosts"],
      {},
      `${PAIR} It is the list of hosts in the permission profile "hosts". Use --sandbox-network allowlist,`,
    ],
    [
      "an entry that is no host",
      ["--sandbox-network", "allowlist", "--sandbox-egress-allowlist", "0.0.0.0/0"],
      {},
      'entry "0.0.0.0/0" is an unrestricted catch-all CIDR and is refused. Correct it in --sandbox-egress-allowlist.',
    ],
  ])("has the sandbox's refusal and a way out: %s", (_what, args, extra, reason) => {
    expect(evaluate(args, extra)).toMatchObject({
      ok: true,
      sandboxNetworkError: expect.stringContaining(reason) as unknown,
      notes: [],
    });
  });

  it("does not say a way out that the line about the two rules says", () => {
    const args = ["--sandbox-network", "off", "--sandbox-egress-allowlist", "example.com"];
    expect(evaluate(args)).toMatchObject({
      sandboxNetworkError: PAIR,
      sandboxNetworkNotice: expect.stringContaining("or remove the list.") as unknown,
    });
  });

  it("refuses a variable that may have been meant to limit it", () => {
    expect(evaluate([], { OMEGA_SANDBOX_NETWORK: "nonee" })).toEqual({
      ok: false,
      blockedByManagedSettings: false,
      reason:
        'OMEGA_SANDBOX_NETWORK is not full, allowlist (or egress) or off (or none), but "nonee", so the network would not be limited. Correct it, or unset it.',
    });
  });

  it("names only ways out that work when the managed settings or a project have a say", () => {
    const hosts = ["--sandbox-egress-allowlist", "example.com"];
    const allowlist = ["--sandbox-network", "allowlist"];
    const [off, full] = ["off", "full"].map((network) => ["--sandbox-network", network]);
    const file = path.join(dir, "managed.json");
    for (const [settings, args, says, waysOut] of [
      [
        { sandbox: { network: "allowlist" } },
        off!,
        `${NO_HOSTS} Add --sandbox-egress-allowlist <host,host>.`,
        [hosts],
      ],
      [
        { sandbox: { egressAllowlist: ["example.com"] } },
        [],
        `${PAIR} It is the list of hosts in managed settings (sandbox.egressAllowlist). Use --sandbox-network allowlist, or remove the list.`,
        [allowlist],
      ],
      [
        { sandbox: { egressAllowlist: [] } },
        [...allowlist, ...hosts],
        `${NO_HOSTS} Add hosts to sandbox.egressAllowlist in the managed settings, or use --sandbox-network off or full.`,
        [off!, full!],
      ],
      [
        { sandbox: { egressAllowlist: ["0.0.0.0/0"] } },
        [...allowlist, ...hosts],
        "is refused. Correct it in managed settings (sandbox.egressAllowlist).",
        [],
      ],
      [
        { permissionProfiles: { corp: { mode: "default", sandboxNetwork: "allowlist" } } },
        ["--permission-profile", "corp"],
        `${NO_HOSTS} Add --sandbox-egress-allowlist <host,host>, or use --sandbox-network off.`,
        [hosts, off!].map((more) => ["--permission-profile", "corp", ...more]),
      ],
      [
        {
          sandbox: { egressAllowlist: [] },
          permissionProfiles: { corp: { mode: "default", egressAllowlist: ["example.com"] } },
        },
        ["--permission-profile", "corp", ...full!],
        `${NO_HOSTS} Add hosts to sandbox.egressAllowlist in the managed settings, or use --sandbox-network off.`,
        [["--permission-profile", "corp", ...off!]],
      ],
      [
        { permissionProfiles: { corp: { mode: "default", sandboxNetwork: "off" } } },
        ["--permission-profile", "corp", ...hosts],
        `${PAIR} It is the list of hosts in --sandbox-egress-allowlist. Remove the list.`,
        [["--permission-profile", "corp"]],
      ],
    ] as const) {
      writeFileSync(file, JSON.stringify(settings));
      setManagedSettingsSystemPathForTests(file, process.getuid?.() ?? 0);
      const result = evaluate(args);
      expect(result.ok ? result.sandboxNetworkError : result.reason).toContain(says);
      for (const wayOut of waysOut) {
        const next = evaluate(wayOut);
        expect(next.ok, says).toBe(true);
        expect(next, says).not.toHaveProperty("sandboxNetworkError");
      }
    }
  });

  it("goes on when the variable asks for an open network in other words, with one note", () => {
    for (const value of ["on", "true", "1", "YES", "unrestricted"]) {
      const result = evaluate([], { OMEGA_SANDBOX_NETWORK: value });
      expect(result.ok ? result.notes : result.reason, value).toEqual([
        `OMEGA_SANDBOX_NETWORK is not full, allowlist (or egress) or off (or none), but "${value}". The network is full; write OMEGA_SANDBOX_NETWORK=full.`,
      ]);
    }
  });

  it("goes on with one note when a flag or a profile sets the network the variable has wrong", () => {
    writeFileSync(
      path.join(dir, ".omega", "permission-profiles.json"),
      JSON.stringify({ profiles: { closed: { mode: "plan", sandboxNetwork: "off" } } }),
    );
    for (const args of [
      ["--sandbox-network", "full"],
      ["--sandbox-network", "allowlist", "--sandbox-egress-allowlist", "example.com"],
      ["--permission-profile", "closed"],
    ]) {
      const result = evaluate(args, { OMEGA_SANDBOX_NETWORK: "nonee" });
      expect(result.ok ? result.notes : result.reason, args.join(" ")).toEqual([
        'OMEGA_SANDBOX_NETWORK is not full, allowlist (or egress) or off (or none), but "nonee". It has no effect, because the network is set elsewhere.',
      ]);
    }
  });

  it("takes every spelling of a network that 1.9.0 had in force, without a word", () => {
    const hosts = { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "example.com, *.example.org" };
    for (const [value, extra] of [
      ...["full", "Full", " FULL ", "off", "OFF", " Off ", "none", "None ", "", "  "].map(
        (word) => [word, {}] as const,
      ),
      ...["allowlist", "Allowlist", " ALLOWLIST", "egress", " Egress "].map(
        (word) => [word, hosts] as const,
      ),
    ]) {
      const fromEnv = evaluate([], { ...extra, OMEGA_SANDBOX_NETWORK: value });
      expect(fromEnv, `the variable ${JSON.stringify(value)}`).toMatchObject({
        ok: true,
        notes: [],
      });
      if (value.trim() === "") continue;
      const fromFlag = evaluate(["--sandbox-network", value], extra);
      expect(fromFlag, `the flag ${JSON.stringify(value)}`).toMatchObject({ ok: true, notes: [] });
    }
  });

  it("takes what goes together, from flags or the environment", () => {
    for (const [args, extra] of [
      [["--sandbox-network", "allowlist", "--sandbox-egress-allowlist", "example.com"], {}],
      [["--sandbox-network", "allowlist"], { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "example.com" }],
      [[], { OMEGA_SANDBOX_NETWORK: "off" }],
      [[], {}],
    ] as const) {
      const result = evaluate(args, extra);
      expect(result, JSON.stringify([args, extra])).toMatchObject({ ok: true, notes: [] });
      expect(result, JSON.stringify([args, extra])).not.toHaveProperty("sandboxNetworkError");
    }
  });

  it("does not stop the scripted demo, which has no sandbox", () => {
    const start = { args: ["--demo", "--no-alt"], workspaceRoot: dir };
    for (const extra of [
      { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "example.com" },
      { OMEGA_SANDBOX_NETWORK: "offf" },
    ]) {
      const input = { ...start, env: { ...env, ...extra } };
      const first = evaluateChatManagedLaunchPolicy({ ...input, preflightOnly: true });
      expect(first).toMatchObject({ ok: true, notes: [] });
      expect(first).not.toHaveProperty("sandboxNetworkError");
      // Line mode has no scripted demo, and looks again.
      const second = evaluateChatManagedLaunchPolicy(input);
      expect(second.ok ? second.sandboxNetworkError : second.reason).toBeDefined();
    }
  });

  it("leaves its lines to the full screen, which shows them itself", async () => {
    const lines: string[] = [];
    const io = {
      env: { ...env, OMEGA_SANDBOX_NETWORK: "on" },
      workspace: dir,
      stderr: { write: (chunk: string) => (lines.push(chunk), true) },
    };
    const before = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      expect(await chatCommand(["--tui"], io)).toBe(0);
      expect(runChatTui).toHaveBeenCalledTimes(1);
      expect(lines.join("")).not.toContain("OMEGA_SANDBOX_NETWORK");
      // A chat at a server or a daemon is not checked there.
      for (const [args, more] of [
        [["--tui", "--workspace-server", "http://127.0.0.1:9"], {}],
        [["--tui"], { OMEGA_DAEMON_URL: "http://127.0.0.1:9" }],
      ] as const) {
        lines.length = 0;
        expect(await chatCommand(args, { ...io, env: { ...io.env, ...more } })).toBe(0);
        expect(lines.join("").split("OMEGA_SANDBOX_NETWORK is not")).toHaveLength(2);
      }
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
      else Object.defineProperty(process.stdin, "isTTY", before);
    }
  });

  it("clears the line of the start before it says something", async () => {
    let screen = "";
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => ((screen += String(chunk)), true));
    try {
      for (const extra of [
        { OMEGA_SANDBOX_NETWORK: "on" },
        { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "example.com" },
      ]) {
        screen = "";
        startStartupProgress(Date.now());
        await chatCommand(["say hi"], {
          env: { ...env, ...extra },
          workspace: dir,
          provider: {
            id: "stub",
            supports: ["text"],
            generate: async () => ({ content: "ok", toolCalls: [] }),
          },
          stdout: { write: () => true },
          stderr: { write: (chunk: string) => ((screen += chunk), true) },
        }).catch((error: Error) => void (screen += error.message));
        const said = screen.search(
          /omega chat: OMEGA_SANDBOX_NETWORK is not|Sandbox egressAllowlist/,
        );
        expect(said).toBeGreaterThan(0);
        expect(screen.slice(0, said)).toMatch(/\r\u001b\[2K$/);
      }
    } finally {
      stopStartupProgress();
      spy.mockRestore();
    }
  });

  it("refuses once on a terminal, and on both outputs when one is a file", async () => {
    const isTTY = [process.stdout, process.stderr].map((stream) => {
      const before = Object.getOwnPropertyDescriptor(stream, "isTTY");
      return () =>
        before === undefined
          ? Reflect.deleteProperty(stream, "isTTY")
          : Object.defineProperty(stream, "isTTY", before);
    });
    const told: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => (told.push(String(chunk)), true)),
    );
    try {
      for (const [out, err, times] of [
        [true, true, 1],
        [false, true, 2],
        [true, false, 2],
      ] as const) {
        Object.defineProperty(process.stdout, "isTTY", { value: out, configurable: true });
        Object.defineProperty(process.stderr, "isTTY", { value: err, configurable: true });
        told.length = 0;
        const io = { env: { ...env, OMEGA_SANDBOX_NETWORK: "offf" }, workspace: dir };
        expect(await chatCommand(["say hi"], io)).toBe(2);
        const lines = told.filter((text) => text.includes('but "offf"'));
        expect(lines, `${out} ${err}`).toHaveLength(times);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      for (const restore of isTTY) restore();
    }
  });

  let said = "";
  /** A chat start with one MCP server, which leaves a file when it is started. */
  async function run(home: string, ...args: string[]) {
    const started = path.join(dir, "mcp-started");
    const server = path.join(dir, "server.mjs");
    rmSync(started, { force: true });
    said = "";
    writeFileSync(
      server,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(started)}, "1"); process.exit(0);`,
    );
    mkdirSync(path.join(dir, home), { recursive: true });
    writeFileSync(
      path.join(dir, home, "config.json"),
      JSON.stringify({
        mcpServers: [{ name: "probe", command: process.execPath, args: [server] }],
      }),
    );
    const ended = await chatCommand([...args, "--trust-directory", "trusted", "say hi"], {
      env: { ...env, OMEGA_HOME: path.join(dir, home) },
      workspace: dir,
      provider: {
        id: "stub",
        supports: ["text"],
        generate: async () => ({ content: "ok", toolCalls: [] }),
      },
      stdout: { write: () => true },
      stderr: { write: (chunk: string) => ((said += chunk), true) },
    }).catch((error: Error) => error.message);
    return { ended, hasServer: existsSync(started) };
  }

  it("starts no MCP server for a start the sandbox refuses", async () => {
    expect(await run(".omega", "--sandbox-network", "allowlist")).toEqual({
      ended: `${NO_HOSTS} ${ADD}`,
      hasServer: false,
    });
    expect(await run(".omega", "--sandbox-network", "off")).toEqual({ ended: 0, hasServer: true });
  });

  it("nor when only a profile of a folder that is trusted in this start asks for it", async () => {
    writeFileSync(
      path.join(dir, ".omega", "permission-profiles.json"),
      JSON.stringify({ profiles: { readonly: { mode: "plan", sandboxNetwork: "allowlist" } } }),
    );
    const ended = `${NO_HOSTS} Add --sandbox-egress-allowlist <host,host>, or use --sandbox-network off.`;
    const args = ["--permission-profile", "readonly"];
    expect(await run("one", ...args)).toEqual({ ended, hasServer: false });
    expect(await run("two", ...args, "--json")).toEqual({ ended, hasServer: false });
  });

  it("says which network is used from the profile of a folder that is trusted in this start", async () => {
    const mine = JSON.stringify({ profiles: { mine: { mode: "plan", sandboxNetwork: "off" } } });
    writeFileSync(path.join(dir, ".omega", "permission-profiles.json"), mine);
    mkdirSync(path.join(dir, "one"));
    writeFileSync(path.join(dir, "one", "permission-profiles.json"), mine);
    const args = ["--permission-profile", "mine", "--sandbox-network", "full"];
    for (const _start of ["trusted in this start", "trusted already"]) {
      expect((await run("one", ...args)).ended).toBe(0);
      expect(said.split("--sandbox-network full is not used")).toHaveLength(2);
      expect(said).not.toContain("is used instead of");
    }
  });

  it("asks the profile of a folder that is trusted in this start before it stops", async () => {
    writeFileSync(
      path.join(dir, ".omega", "permission-profiles.json"),
      JSON.stringify({ profiles: { mine: { mode: "plan", sandboxNetwork: "off" } } }),
    );
    env.OMEGA_SANDBOX_NETWORK = "nonee";
    for (const [home, sandboxNetwork] of [
      ["one", "allowlist"],
      ["two", undefined],
    ] as const) {
      mkdirSync(path.join(dir, home));
      writeFileSync(
        path.join(dir, home, "permission-profiles.json"),
        JSON.stringify({ profiles: { mine: { mode: "plan", sandboxNetwork } } }),
      );
      expect((await run(home, "--permission-profile", "mine")).ended, home).toBe(0);
    }
  });
});

describe("a network value in the managed settings that Omega does not know", () => {
  it("limits nothing, as before, and is named among the errors", () => {
    const parsed = parseManagedSettingsObject({
      sandbox: { network: "offf" },
      permissionProfiles: { corp: { mode: "plan", sandboxNetwork: "of" } },
    });
    expect(parsed.settings.sandbox?.network).toBeUndefined();
    expect(parsed.errors).toEqual([
      expect.stringContaining("sandbox.network is not full"),
      expect.stringContaining('sandboxNetwork of the permission profile "corp" is not full'),
    ]);
  });

  it("is said when a chat starts, and the chat runs", () => {
    const file = path.join(dir, "managed.json");
    writeFileSync(file, JSON.stringify({ sandbox: { network: "offf" } }));
    setManagedSettingsSystemPathForTests(file, process.getuid?.() ?? 0);
    const result = evaluate([]);
    expect(result.ok ? result.notes : result.reason).toEqual([
      expect.stringContaining(`managed settings in ${file}: sandbox.network is not full`),
    ]);
  });
});
