import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
import { ChatSlashRegistry } from "../chat-slash-registry.js";

vi.setConfig({ testTimeout: 30_000 }); // whole chat starts

let dir: string;
let file: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "omega-profile-check-"));
  file = path.join(dir, ".omega", "permission-profiles.json");
  mkdirSync(path.dirname(file));
  env = { PATH: process.env.PATH ?? "", HOME: dir, OMEGA_HOME: path.join(dir, ".omega") };
  setManagedSettingsSystemPathForTests(path.join(dir, "no-managed-settings.json"));
  recordDirectoryTrustDecision({
    workspaceRoot: dir,
    decision: "trusted",
    sessionId: "profile-check",
    env,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const profiles = (value: unknown) => writeFileSync(file, JSON.stringify({ profiles: value }));

/** One prompt with the profile: the exit code, what was printed, the lines on standard error and the calls made. */
async function start(args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}, workspace = dir) {
  let out = "";
  let calls = 0;
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(
    (chunk) => (lines.push(String(chunk)), true),
  );
  const provider: ModelProvider = {
    id: "stub",
    supports: ["text"],
    generate: async () => ({ content: `answer ${(calls += 1)}`, toolCalls: [] }),
  };
  const stdout = { write: (chunk: string) => ((out += chunk), true) };
  const code = await chatCommand([...args, "say hi"], {
    env: { ...env, ...extraEnv },
    workspace,
    provider,
    stdout,
  });
  vi.restoreAllMocks();
  return { code, out, calls, notes: lines.filter((line) => line.startsWith("omega chat: ")) };
}

describe("a mistake in the permission profile a start asks for", () => {
  it.each([
    [
      "a rule that is not a list",
      { tools: { deny: "terminal_exec" } },
      'tools.deny is not a list, as in "deny": ["terminal_exec"]',
    ],
    [
      "a rule that is an object",
      { tools: { ask: { terminal_exec: true } } },
      "tools.ask is not a list",
    ],
    [
      "an item that is an object",
      { tools: { deny: [{ name: "terminal_exec" }] } },
      'an item of tools.deny is not a name, as in "deny": ["terminal_exec"]',
    ],
    ["an item that is a list", { tools: { deny: [["terminal_exec"]] } }, "an item of tools.deny"],
    [
      "tools that are a list",
      { tools: ["terminal_exec"] },
      "tools is not an object with the lists deny and ask",
    ],
    ["misspelt tools", { Tools: { deny: ["x"] } }, '"Tools" is not read (write tools)'],
    [
      "a misspelt rule",
      { tools: { denny: ["terminal_exec"] } },
      '"denny" in tools is not read (write it as deny)',
    ],
    [
      "a rule under another word",
      { tools: { block: ["terminal_exec"] } },
      '"block" in tools is not read (write it as deny)',
    ],
    ["a rule as text", { tools: { disallow: "terminal_exec" } }, "(write it as deny)"],
    [
      "a list that asks",
      { tools: { requireApproval: ["terminal_exec"] } },
      '"requireApproval" in tools is not read (write it as ask)',
    ],
    [
      "hosts under a plain name",
      { hosts: ["a.example"] },
      '"hosts" is not read (write egressAllowlist)',
    ],
    ["tools that are switched off", { disabledTools: ["terminal_exec"] }, '"disabledTools" is not'],
    [
      "a list that asks, with the word only",
      { tools: { askOnlyOnce: ["terminal_exec"] } },
      '"askOnlyOnce" in tools is not read (write it as ask)',
    ],
    [
      "a list of the only tools",
      { tools: { only: ["file_read"] } },
      '"only" in tools is not read (write the tools that are not in it as deny)',
    ],
    [
      "a list of the only servers, beside a rule",
      { tools: { deny: ["github"], onlyServers: ["github"] } },
      '"onlyServers" in tools is not read',
    ],
    [
      "a tool that is denied",
      { tools: { terminal_exec: "deny" } },
      '"terminal_exec" in tools is not read (write "deny": ["terminal_exec"])',
    ],
    ["a tool that asks", { tools: { terminal_exec: "ask" } }, '(write "ask": ["terminal_exec"])'],
    [
      "a tool that is off",
      { tools: { terminal_exec: false } },
      '(write "deny": ["terminal_exec"])',
    ],
    [
      "a rule inside a tool",
      { tools: { bash: { "rm *": "deny" } } },
      '"bash" in tools is not read',
    ],
    [
      "a remark beside a lost rule",
      { tools: { deny: ["file_write"], owner: "me", denied: ["terminal_exec"] } },
      '"denied" in tools is not read',
    ],
    [
      "a rule outside tools",
      { deny: ["terminal_exec"] },
      '"deny" is not read there (write it as deny inside tools)',
    ],
    ["a misspelt rule outside tools", { denny: ["terminal_exec"] }, '"denny" is not read there'],
    ["another word outside tools", { disallow: ["x"] }, '"disallow" is not read there'],
    ["denied outside tools", { denied: "terminal_exec" }, '"denied" is not read there'],
    [
      "rules in a block of another agent",
      { permissions: { allow: ["Read"], deny: ["Bash"] } },
      '"permissions" is not read there',
    ],
    [
      "an unknown network",
      { sandboxNetwork: "offf" },
      'sandboxNetwork is not full, allowlist (or egress) or off (or none), but "offf"',
    ],
    ["a network that is false", { sandboxNetwork: false }, "(or none), but false"],
    ["a misspelt network", { sandbox_network: "off" }, "(write sandboxNetwork: full, allowlist"],
    ["a network under a short name", { network: "off" }, '"network" is not read (write sandbox'],
    ["a network in a block", { sandbox: { network: "none" } }, '"sandbox" is not read (write sand'],
    [
      "hosts that are not a list",
      { egressAllowlist: "example.com" },
      'egressAllowlist is not a list, as in ["example.com"]',
    ],
    ["hosts under another name", { allowedHosts: ["x.dev"] }, "(write egressAllowlist)"],
    [
      "confinement in a block",
      { sandbox: { confineShell: "required" } },
      "(take it out, and start",
    ],
    [
      "confinement it does not read",
      { confineShell: "required" },
      "OMEGA_SHELL_CONFINEMENT=required",
    ],
  ])("stops the start when a limit would be lost: %s", async (_what, part, problem) => {
    profiles({ mine: { mode: "plan", ...part }, good: { mode: "plan" } });
    const { code, out, calls } = await start(["--permission-profile", "mine"]);
    expect({ code, calls }).toEqual({ code: 2, calls: 0 });
    expect(out).toContain(problem);
    expect(out).toContain(
      `Fix it in ${file}. To start without it, leave --permission-profile out.`,
    );
    expect(out).not.toContain("managed settings");
    // Only the profile asked for counts.
    expect(await start(["--permission-profile", "good"])).toMatchObject({
      code: 0,
      calls: 1,
      notes: [],
    });
    expect(await start([])).toMatchObject({ code: 0, calls: 1, notes: [] });
  });

  it.each([
    ["an allow that is not a list", { tools: { allow: "file_read" } }, "tools.allow is not a list"],
    [
      "an item that is not a name",
      { tools: { deny: ["terminal_exec", 7] } },
      "an item of tools.deny is not a name",
    ],
    ["a network of spaces", { sandboxNetwork: "  " }, "sandboxNetwork is not full"],
    ["a network that is on", { sandboxNetwork: "on" }, "sandboxNetwork is not full"],
    ["an open network", { sandboxNetwork: "unrestricted" }, "sandboxNetwork is not full"],
    ["an open network under another name", { network: "full" }, '"network" is not read'],
    [
      "a list that allows",
      { tools: { permit: ["x"] } },
      'the list "permit" in tools is NOT in force, because "permit" is not read there',
    ],
    ["another list that allows", { tools: { autoApprove: ["x"] } }, 'the list "autoApprove" in'],
    ["a list of tools that only read", { tools: { readOnly: ["x"] } }, 'the list "readOnly" in'],
    ["a text beside a rule", { tools: { deny: ["x"], default: "me" } }, '"default" in tools'],
    ["a rule that is off", { tools: { ask: "never" } }, "tools.ask is not a list"],
    ["no confirmation", { tools: { confirm: "never" } }, '"confirm" in tools is not read'],
    ["no approval", { tools: { approval: "none" } }, '"approval" in tools is not read'],
    ["a setting that is off", { tools: { verbose: false } }, '"verbose" in tools is not read'],
    ["a sandbox that is off", { sandbox: { enabled: false } }, '"sandbox" is not read'],
    [
      "a sandbox block that limits nothing",
      { sandbox: { confineShell: "off", confineMcp: false, allowRead: ["x"], network: "full" } },
      '"sandbox" is not read',
    ],
    ["every host", { allowedHosts: ["*"] }, '"allowedHosts" is not read'],
    [
      "lists that may or may not be limits",
      { tools: { deny: ["z"], servers: ["x"], shell: ["y"] } },
      'the list "servers" in tools is NOT in force, because "servers" is not read there; the list "shell" in tools is NOT in force',
    ],
    [
      "words about a rule",
      { denyMessage: "ask me", tools: { blockedBy: "me", askOwner: "x", blockSize: 4096 } },
      '"denyMessage" is not read; "blockedBy" in tools is not read',
    ],
    ["a network number", { network: 30 }, '"network" is not read'],
    ["every host as text", { egressAllowlist: "*" }, "egressAllowlist is not a list"],
    ["an empty rule", { tools: { denny: [] } }, '"denny" in tools is not read'],
    ["a key Omega does not have", { extends: "readonly" }, '"extends" is not read'],
    [
      "a rule that is there twice",
      { deny: ["x"], tools: { deny: ["x", "y"] } },
      '"deny" is not read',
    ],
    [
      "a network that is off anyway",
      { sandboxNetwork: "off", network: "off" },
      '"network" is not read',
    ],
  ])("goes on with one line when nothing is lost: %s", async (_what, part, problem) => {
    profiles({ mine: { mode: "plan", ...part } });
    const { code, calls, notes } = await start(["--permission-profile", "mine"]);
    expect({ code, calls }).toEqual({ code: 0, calls: 1 });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`${file} has a part without effect: ${problem}`);
  });

  it.each<[string, object, readonly string[], NodeJS.ProcessEnv]>([
    ["a network the flag closes", { sandboxNetwork: "offf" }, ["--sandbox-network", "off"], {}],
    ["a network the flag opens", { sandboxNetwork: "offf" }, ["--sandbox-network", "full"], {}],
    ["a misspelt network", { sandbox_network: "off" }, ["--sandbox-network", "none"], {}],
    ["a network in a block", { sandbox: { network: "off" } }, ["--sandbox-network=off"], {}],
    ["a network the variable closes", { network: "no" }, [], { OMEGA_SANDBOX_NETWORK: " OFF " }],
    ["a wrong network", { sandboxNetwork: "offf" }, [], { OMEGA_SANDBOX_NETWORK: "none" }],
    ["hosts without a network", { allowedHosts: ["x.dev"] }, ["--sandbox-network", "off"], {}],
    ["hosts, and a full one", { egressAllowlist: "x.dev" }, ["--sandbox-network", "full"], {}],
    [
      "hosts the flag has",
      { sandboxNetwork: "egress", egressAllowlist: "x.dev" },
      ["--sandbox-egress-allowlist", "x.dev"],
      {},
    ],
    ["confinement", { confineShell: "required" }, [], { OMEGA_SHELL_CONFINEMENT: "Required" }],
  ])(
    "goes on with one line, as in 1.9.0, when the start has the limit from elsewhere: %s",
    async (_what, part, args, extra) => {
      profiles({ mine: { mode: "plan", ...part } });
      const work = path.join(dir, "work");
      mkdirSync(work);
      recordDirectoryTrustDecision({
        workspaceRoot: work,
        decision: "trusted",
        sessionId: "p",
        env,
      });
      const asked = await start(["--permission-profile", "mine", ...args], extra, work);
      expect(asked).toMatchObject({ code: 0, calls: 1 });
      expect(asked.notes).toEqual([expect.stringContaining(`${file} has a part without effect: `)]);
    },
  );

  it("names hosts that stand in a block, or under another name, when the start would have other hosts", async () => {
    const work = path.join(dir, "work");
    mkdirSync(work);
    recordDirectoryTrustDecision({ workspaceRoot: work, decision: "trusted", sessionId: "p", env });
    const hosts = ["a.example"];
    const other = { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "b.example" };
    const args = ["--permission-profile", "mine", "--sandbox-network", "allowlist"];
    const named = "sandboxNetwork: full, allowlist (or egress) or off (or none), and ";
    for (const [part, write] of [
      [{ sandbox: { network: "allowlist", egressAllowlist: hosts } }, named],
      [{ sandbox: { network: { mode: "allowlist", allow: hosts } } }, named],
      [{ network: { mode: "allowlist", hosts } }, named],
      [{ sandboxNetwork: "allowlist", sandbox: { allowedHosts: hosts } }, ""],
      [{ sandboxNetwork: "allowlist", network: { allow: hosts } }, ""],
    ] as const) {
      profiles({ mine: { mode: "default", ...part } });
      const { code, calls, out } = await start(args, other, work);
      expect({ code, calls }, JSON.stringify(part)).toEqual({ code: 2, calls: 0 });
      expect(out).toContain(`is not read (write ${write}the hosts as egressAllowlist). Fix it in`);
      const typed = await start([...args, "--sandbox-egress-allowlist", "b.example"], {}, work);
      expect(typed, JSON.stringify(part)).toMatchObject({ code: 0, calls: 1 });
      expect(typed.notes).toEqual([expect.stringContaining("has a part without effect: ")]);
    }
    const both = { mode: "default", sandboxNetwork: "allowlist", egressAllowlist: hosts, hosts };
    profiles({ mine: both });
    const same = await start(args, other, work);
    expect(same).toMatchObject({ code: 0, calls: 1 });
    expect(same.notes).toEqual([expect.stringContaining('without effect: "hosts" is not read')]);
    profiles({ mine: { ...both, egressAllowlist: [...hosts, "b.example"] } });
    expect(await start(args, other, work)).toMatchObject({ code: 2, calls: 0 });
    for (const part of [{ hosts }, { allowHosts: hosts }]) {
      profiles({ mine: { mode: "default", sandboxNetwork: "allowlist", ...part } });
      const lost = await start(args, other, work);
      expect(lost, JSON.stringify(part)).toMatchObject({ code: 2, calls: 0 });
    }
  });

  it("names the limit a flag could not have lifted, in a project's profile or one the managed settings choose", async () => {
    const work = path.join(dir, "work");
    mkdirSync(path.join(work, ".omega"), { recursive: true });
    recordDirectoryTrustDecision({ workspaceRoot: work, decision: "trusted", sessionId: "p", env });
    const ofProject = path.join(work, ".omega", "permission-profiles.json");
    const managed = path.join(dir, "managed.json");
    writeFileSync(managed, JSON.stringify({ defaultPermissionProfile: "mine" }));
    let extra: NodeJS.ProcessEnv = {};
    const starts = async (part: object, ...args: string[]) => {
      const text = JSON.stringify({ profiles: { mine: { mode: "plan", ...part } } });
      writeFileSync(ofProject, text);
      const project = await start(["--permission-profile", "mine", ...args], extra, work);
      rmSync(ofProject);
      writeFileSync(file, text);
      setManagedSettingsSystemPathForTests(managed, process.getuid?.() ?? 0);
      const chosen = await start(args, extra, work);
      setManagedSettingsSystemPathForTests(path.join(dir, "no-managed-settings.json"));
      rmSync(file);
      return [project, chosen];
    };
    const [full, off] = ["full", "off"].map((network) => `--sandbox-network=${network}`);
    for (const part of [{ sandboxNetwork: "offf" }, { network: "off" }, { egressAllowlist: "x" }]) {
      for (const { code, notes } of await starts(part, full!)) {
        expect(code, JSON.stringify(part)).toBe(0);
        expect(notes).toEqual([
          expect.stringContaining('a limit of permission profile "mine" is NOT in force: '),
        ]);
      }
      for (const { code, notes } of await starts(part, off!)) {
        expect(code, JSON.stringify(part)).toBe(0);
        expect(notes).toEqual([expect.stringContaining("has a part without effect: ")]);
      }
    }
    // The option counts before the variable, so the variable does not close the network either.
    extra = { OMEGA_SANDBOX_NETWORK: "off" };
    for (const part of [{ sandboxNetwork: "offf" }, { network: "off" }])
      for (const { notes } of await starts(part, full!))
        expect(notes).toEqual([expect.stringContaining('"mine" is NOT in force: ')]);
    // The hosts of the profile limit the network, so the wrong word next to them loses nothing.
    const part = { sandboxNetwork: "allow-list", egressAllowlist: ["x.dev"] };
    for (const { code, notes } of await starts(part, full!)) {
      expect(code).toBe(0);
      expect(notes).toEqual([
        expect.stringContaining("has a part without effect: sandboxNetwork is not "),
        expect.stringContaining("--sandbox-network full is not used: "),
      ]);
    }
  });

  it("does not send a person to the variable for a confinement that is set elsewhere", async () => {
    profiles({ mine: { mode: "plan", confineShell: "required" } });
    const args = ["--permission-profile", "mine"];
    const { notes } = await start(args, { OMEGA_SHELL_CONFINEMENT: "required" });
    expect(notes).toEqual([expect.stringContaining("(take it out; how the shell is confined is")]);
    expect((await start(args)).out).toContain(
      "(take it out, and start with OMEGA_SHELL_CONFINEMENT=required)",
    );
  });

  it("still stops when what is set elsewhere does not hold the limit", async () => {
    for (const [part, args, extra] of [
      [{ sandboxNetwork: "offf" }, [], { OMEGA_SANDBOX_NETWORK: "full" }],
      [{ confineShell: "required" }, [], { OMEGA_SHELL_CONFINEMENT: "auto" }],
      [{ tools: { denny: ["x"] } }, ["--sandbox-network", "off"], {}],
    ] as const) {
      profiles({ mine: { mode: "plan", ...part } });
      const asked = await start(["--permission-profile", "mine", ...args], extra);
      expect(asked, JSON.stringify(part)).toMatchObject({ code: 2, calls: 0 });
    }
  });

  it.each<[string, unknown]>([
    ...["off", "OFF", " none ", "None", "full", " Full"].map(
      (sandboxNetwork): [string, unknown] => [
        `the network ${JSON.stringify(sandboxNetwork)}`,
        { sandboxNetwork },
      ],
    ),
    ...["allowlist", "Egress ", "ALLOWLIST"].map((sandboxNetwork): [string, unknown] => [
      `the network ${JSON.stringify(sandboxNetwork)} with hosts`,
      { sandboxNetwork, egressAllowlist: ["example.com", " *.example.org "] },
    ]),
    ["rules", { tools: { allow: ["file_read"], deny: ["terminal_exec", "mcp:*"], ask: ["*"] } }],
    ["a rule that is there twice", { tools: { deny: ["a", "a"] } }],
    ["empty lists", { tools: { allow: [], deny: [], ask: [] }, egressAllowlist: [] }],
    ["no tools", { tools: {} }],
    ["a description", { description: " x " }],
  ])(
    "starts without a word when all of a profile is in force, as in 1.9.0: %s",
    async (_what, part) => {
      const entry = { mode: "plan", ...(part as object) };
      // With and without "profiles" around it, and in the project's file too.
      for (const text of [{ profiles: { mine: entry } }, { mine: entry }]) {
        writeFileSync(file, JSON.stringify(text));
        expect(await start(["--permission-profile", " mine "])).toMatchObject({
          code: 0,
          calls: 1,
          notes: [],
        });
      }
    },
  );

  it.each(["default", "auto-edit", "plan", "full-access"])(
    "starts without a word in the mode %s",
    async (mode) => {
      profiles({ mine: { mode } });
      expect(await start(["--permission-profile", "mine"])).toMatchObject({ code: 0, notes: [] });
    },
  );

  it("names a mode it does not know", async () => {
    profiles({ mine: { mode: "Plan", tools: { deny: ["x"] } } });
    const { code, out } = await start(["--permission-profile", "mine"]);
    expect(code).toBe(2);
    expect(out).toContain('default, auto-edit, plan or full-access, not "Plan"');
  });

  it("prints a key with a line break or an escape sequence as part of its one line", async () => {
    const forged = "x\n\u001b[2Komega chat: all limits are in force";
    profiles({
      note: { mode: "plan", [forged]: "y" },
      stop: { mode: "plan", tools: { [`deny${forged}`]: ["terminal_exec"] } },
    });
    const { notes } = await start(["--permission-profile", "note"]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.trimEnd()).not.toMatch(/[\n\u001b]/);
    expect(notes[0]).toContain("x\\u000a\\u001b[2Komega chat: all limits are in force");
    const { code, out } = await start(["--permission-profile", "stop"]);
    expect(code).toBe(2);
    expect(out).toContain("\\u000a\\u001b[2K");
    expect(out).not.toMatch(/^omega chat: all limits/m);
  });

  it("says nothing about a remark or a field that is null", async () => {
    profiles({
      mine: {
        mode: "plan",
        comment: "x",
        owner: "me",
        version: 2,
        tags: ["ci"],
        tools: {
          deny: ["x"],
          ask: null,
          note: "x",
          owner: "me",
          reason: "x",
          title: "x",
          _why: ["x"],
        },
        sandboxNetwork: null,
      },
    });
    expect(await start(["--permission-profile", "mine"])).toMatchObject({ code: 0, notes: [] });
  });

  it.each<[string, (text: string) => Buffer]>([
    ["a byte order mark", (text) => Buffer.from(`\ufeff${text}`, "utf8")],
    ["UTF-16", (text) => Buffer.from(`\ufeff${text}`, "utf16le")],
  ])("reads a file with %s as the profile reader does", async (_what, encode) => {
    const write = (deny: unknown) =>
      writeFileSync(
        file,
        encode(JSON.stringify({ profiles: { mine: { mode: "plan", tools: { deny } } } })),
      );
    write("terminal_exec");
    const lost = await start(["--permission-profile", "mine"]);
    expect(lost).toMatchObject({ code: 2, calls: 0 });
    expect(lost.out).toContain("tools.deny is not a list");
    write(["terminal_exec"]);
    expect(await start(["--permission-profile", "mine"])).toMatchObject({ code: 0, notes: [] });
  });

  it("uses the built-in profile when the file cannot give one of that name, and says so", async () => {
    for (const [text, problem] of [
      ['{ "profiles": secret }', "it is not valid JSON"],
      [
        JSON.stringify({ profiles: { readonly: { mode: "plann" } } }),
        '"readonly" there needs a mode',
      ],
    ] as const) {
      writeFileSync(file, text);
      const { code, calls, notes } = await start(["--permission-profile", "readonly"]);
      expect({ code, calls }).toEqual({ code: 0, calls: 1 });
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(problem);
      expect(notes[0]).toContain('and the built-in "readonly" is used');
      expect(notes[0]).not.toContain("secret");
    }
  });

  it.each([
    ["rules, and no mode", { tools: { deny: ["terminal_exec"] } }],
    ["a network that is off, and no mode", { sandboxNetwork: "off" }],
    ["a rule that is not read, and a wrong mode", { mode: "full", deny: ["terminal_exec"] }],
    ["a misspelt mode that lets less happen", { mode: "Plan" }],
  ])("does not use a looser profile instead of an entry with %s", async (_what, entry) => {
    profiles({ "full-access": entry });
    const builtIn = await start(["--permission-profile", "full-access"]);
    expect(builtIn).toMatchObject({ code: 2, calls: 0 });
    expect(builtIn.out).toContain(`"full-access" there needs a mode`);
    expect(builtIn.out).toContain(`Fix it in ${file}.`);
  });

  it("uses the profile in its place, with one line, when that one has every limit of the entry", async () => {
    const plan = { mode: "Plan" };
    for (const entry of [
      { ...plan, sandboxNetwork: "off" },
      { ...plan, sandboxNetwork: "offf" },
      { ...plan, network: "off" },
      { sandboxNetwork: "allowlist", egressAllowlist: ["a.example"] },
    ]) {
      profiles({ readonly: entry });
      const { code, calls, notes } = await start(["--permission-profile", "readonly"]);
      expect({ code, calls }, JSON.stringify(entry)).toEqual({ code: 0, calls: 1 });
      expect(notes).toEqual([expect.stringContaining('and the built-in "readonly" is used')]);
    }
  });

  it("does not open more hosts than an entry without a mode lists", async () => {
    profiles({ "auto-edit": { sandboxNetwork: "allowlist", egressAllowlist: ["a.example"] } });
    const args = ["--permission-profile", "auto-edit", "--sandbox-network", "allowlist"];
    const more = { OMEGA_SANDBOX_EGRESS_ALLOWLIST: "a.example,b.example" };
    expect(await start(args, more)).toMatchObject({ code: 2, calls: 0 });
    const typed = [...args, "--sandbox-egress-allowlist", "b.example"];
    expect(await start(typed)).toMatchObject({ code: 0, calls: 1 });
    // Without the option the network would be open.
    profiles({ "auto-edit": { egressAllowlist: ["a.example"] } });
    const plain = args.slice(0, 2);
    expect(await start(plain)).toMatchObject({ code: 2, calls: 0 });
    profiles({ "auto-edit": { sandboxNetwork: "egress", sandbox: { hosts: ["a.example"] } } });
    expect(await start(plain, { OMEGA_SANDBOX_NETWORK: "off" })).toMatchObject({ code: 0 });
  });

  it("counts the network that is in force with the profile in the place of a project's entry", async () => {
    const work = path.join(dir, "work");
    mkdirSync(path.join(work, ".omega"), { recursive: true });
    recordDirectoryTrustDecision({ workspaceRoot: work, decision: "trusted", sessionId: "p", env });
    const ofProject = path.join(work, ".omega", "permission-profiles.json");
    const listed = { sandboxNetwork: "allowlist", egressAllowlist: ["a.example"] };
    const allowlist = ["--sandbox-network", "allowlist", "--sandbox-egress-allowlist", "b.example"];
    const [off, full] = ["off", "full"].map((sandboxNetwork) => ({ sandboxNetwork }));
    for (const [asks, own, args, says] of [
      [off!, off!, ["--sandbox-network", "full"], '"mine" is NOT in force: '],
      [listed, listed, [], "without effect: "],
      [listed, listed, allowlist, '"mine" is NOT in force: '],
      [listed, listed, ["--sandbox-network", "full"], '"mine" is NOT in force: '],
      [{ sandboxNetwork: "allowlist" }, full!, allowlist, "without effect: "],
    ] as const) {
      writeFileSync(ofProject, JSON.stringify({ mine: asks }));
      profiles({ mine: { mode: "plan", ...own } });
      const { code, notes } = await start(["--permission-profile", "mine", ...args], {}, work);
      expect(code).toBe(0);
      expect(notes[0], JSON.stringify([asks, own, args])).toContain(says);
    }
  });

  it("looks at the project's entry that is passed over for the person's own", async () => {
    const own = path.join(dir, "home");
    const extra = { OMEGA_HOME: own };
    mkdirSync(own);
    recordDirectoryTrustDecision({
      workspaceRoot: dir,
      decision: "trusted",
      sessionId: "profile-check",
      env: { ...env, ...extra },
    });
    writeFileSync(
      path.join(own, "permission-profiles.json"),
      JSON.stringify({ profiles: { mine: { mode: "default" } } }),
    );
    profiles({ mine: { mode: "full", tools: { deny: ["terminal_exec"] } } });
    const lost = await start(["--permission-profile", "mine"], extra);
    expect(lost).toMatchObject({ code: 0, calls: 1 });
    expect(lost.notes).toEqual([
      expect.stringMatching(
        /"mine" is NOT in force: .*the "mine" of your own file is used\. Fix it in/,
      ),
    ]);
    expect(lost.notes[0]).toContain(file);
    writeFileSync(
      path.join(own, "permission-profiles.json"),
      JSON.stringify({ profiles: { mine: { mode: "plan", tools: { deny: ["a", "b"] } } } }),
    );
    for (const entry of [{ mode: "full" }, { mode: "Plan", tools: { deny: ["a"], ask: ["b"] } }]) {
      profiles({ mine: entry });
      const { code, notes } = await start(["--permission-profile", "mine"], extra);
      expect(code).toBe(0);
      expect(notes).toEqual([
        expect.stringMatching(/has a part without effect: .*the "mine" of your own file is used/),
      ]);
    }
  });

  it("never stops a start for a mistake in a project's file, and says which limit is missing", async () => {
    recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "reduced", sessionId: "p", env });
    const own = path.join(dir, "home");
    mkdirSync(own);
    const args = ["--trust-directory", "trusted", "--permission-profile", "readonly"];
    profiles({ readonly: { mode: "plan", extends: "x", tools: { denny: ["terminal_exec"] } } });
    // The folder is trusted in this start, so the file is read after the first check: each line is there once.
    const { code, calls, notes } = await start(args, { OMEGA_HOME: own });
    expect({ code, calls }).toEqual({ code: 0, calls: 1 });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(
      `a limit of permission profile "readonly" is NOT in force: "denny" in tools is not read (write it as deny). Fix it in ${file}.`,
    );
    expect(notes[0]).toContain('has a part without effect: "extends" is not read');
    // The same mistake in the person's own file stops it, and the way out fits a profile nobody typed.
    writeFileSync(
      path.join(own, "permission-profiles.json"),
      JSON.stringify({ profiles: { corp: { mode: "plan", deny: ["terminal_exec"] } } }),
    );
    const managed = path.join(dir, "managed.json");
    writeFileSync(managed, JSON.stringify({ defaultPermissionProfile: "corp" }));
    setManagedSettingsSystemPathForTests(managed, process.getuid?.() ?? 0);
    const refused = await start([], { OMEGA_HOME: own });
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("name another one with --permission-profile");
    expect(refused.out).not.toContain("managed settings");
  });

  it("starts with the project's profile of a folder that is trusted in this start, whatever the person's own has wrong", async () => {
    const own = path.join(dir, "home");
    mkdirSync(own);
    writeFileSync(
      path.join(own, "permission-profiles.json"),
      JSON.stringify({ profiles: { mine: { mode: "plan", deny: ["terminal_exec"] } } }),
    );
    profiles({ mine: { mode: "plan" } });
    const args = ["--permission-profile", "mine"];
    const refused = await start(args, { OMEGA_HOME: own });
    expect(refused).toMatchObject({ code: 2, calls: 0 });
    expect(refused.out).toContain("a limit it sets would be missing");
    expect(
      await start(["--trust-directory", "trusted", ...args], { OMEGA_HOME: own }),
    ).toMatchObject({ code: 0, calls: 1, notes: [] });
  });

  it("blames the managed settings for a name nobody knows only when they ask for it", async () => {
    const typed = await start(["--permission-profile", "redonly"]);
    expect(typed.code).toBe(2);
    expect(typed.out).toMatch(/^Unknown permission profile "redonly"/);
    const managed = path.join(dir, "managed.json");
    writeFileSync(managed, JSON.stringify({ defaultPermissionProfile: "corp" }));
    setManagedSettingsSystemPathForTests(managed, process.getuid?.() ?? 0);
    const asked = await start([]);
    expect(asked.code).toBe(2);
    expect(asked.out).toMatch(/^Blocked by managed settings: Unknown permission profile "corp"/);
  });

  it("names the file when a profile of that name is only there, and cannot be read", async () => {
    writeFileSync(file, "{");
    const { code, out } = await start(["--permission-profile", "mine"]);
    expect(code).toBe(2);
    expect(out).toContain(
      `Permission profile "mine" could not be read from ${file}: it is not valid JSON.`,
    );
  });

  it("prints the names and rules of a file as one line each, wherever they are listed", async () => {
    const forged = "x\n\u001b[2KAll limits are in force";
    profiles({ [forged]: { mode: "plan", description: forged, tools: { deny: [forged] } } });
    const { out: refused, code } = await start(["--permission-profile", "redonly"]);
    expect(code).toBe(2);
    expect(refused).toContain("readonly, safe-dev, x\\u000a\\u001b[2KAll limits are in force.");
    let out = "";
    const state = createDefaultChatOperatorState();
    const io = { env, stdout: { write: (chunk: string) => ((out += chunk), true) } };
    const registry = new ChatSlashRegistry<void>().registerAll(
      createSafetyControlSlashCommands<void>({ io, state, workspaceRoot: dir, json: false }),
    );
    await registry.dispatch("/permission-profile list", undefined);
    expect(out).toContain("x\\u000a\\u001b[2KAll limits are in force (project, mode=plan)");
    expect(refused + out).not.toContain("\u001b[2K");
  });

  it("is not used by /permission-profile use either", async () => {
    profiles({ mine: { mode: "full-access", tools: { denny: ["terminal_exec"] } } });
    let out = "";
    const state = createDefaultChatOperatorState();
    const io = { env, stdout: { write: (chunk: string) => ((out += chunk), true) } };
    const registry = new ChatSlashRegistry<void>().registerAll(
      createSafetyControlSlashCommands<void>({ io, state, workspaceRoot: dir, json: false }),
    );
    await registry.dispatch("/permission-profile use mine", undefined);
    expect(out).toContain('"denny" in tools is not read');
    expect(state.permissionProfile).toBeUndefined();
    expect(state.permissionMode).toBe("default");
  });
});
