import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedModel } from "./testing.js";
import {
  DockerSandbox,
  LocalSandbox,
  NoopSandbox,
  createSandbox,
  runAgent,
  tool,
  registerRemoteSandboxProvider,
  resetRemoteSandboxProvidersForTests,
  validateAgentSpec,
  type AgentSpec,
  type Sandbox,
  type SandboxPolicy
} from "./index.js";

function spec(sandbox: Record<string, unknown>): AgentSpec {
  return {
    id: "remote-sandbox-spec",
    name: "Remote Sandbox Spec",
    instructions: "Do the work.",
    model: "echo",
    tools: [],
    sandbox
  } as unknown as AgentSpec;
}

function issuesFor(sandbox: Record<string, unknown>): string[] {
  return validateAgentSpec(spec(sandbox)).issues.map((issue) => `${issue.path}: ${issue.message}`);
}

describe("sandbox mode 'remote'", () => {
  afterEach(() => resetRemoteSandboxProvidersForTests());

  it("creates the machine on first use, hands the factory the whole policy, and reuses it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-remote-sandbox-"));
    const seen: SandboxPolicy[] = [];
    registerRemoteSandboxProvider("e2b", (policy) => {
      seen.push(policy);
      return new LocalSandbox({ mode: "local", root });
    });
    const policy: SandboxPolicy = { mode: "remote", provider: "e2b", network: "egress", egressAllowlist: ["example.com"] };
    try {
      const sandbox = createSandbox(policy);
      expect(sandbox.mode).toBe("remote");
      expect(seen).toEqual([]); // building a sandbox pays for nothing
      await sandbox.writeFile("a.txt", "from-remote");
      expect(await sandbox.readFile("a.txt")).toBe("from-remote");
      expect(await sandbox.listFiles(".")).toEqual(["a.txt"]);
      expect(seen).toEqual([policy]); // one machine for all three operations
      await sandbox.dispose?.();
      await expect(sandbox.readFile("a.txt")).rejects.toThrow(/disposed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies the policy's allow and deny lists before anything reaches the machine, and its timeout", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-remote-sandbox-"));
    let built = 0;
    registerRemoteSandboxProvider("daytona", () => {
      built += 1;
      return new LocalSandbox({ mode: "local", root, commandAllowlist: [path.basename(process.execPath)] });
    });
    try {
      const denied = createSandbox({ mode: "remote", provider: "daytona", commandDenylist: ["rm"] });
      await expect(denied.run({ command: "rm", args: ["-rf", "x"] })).rejects.toThrow(/denied by policy: rm/);
      const allowOnly = createSandbox({ mode: "remote", provider: "daytona", commandAllowlist: ["node"] });
      await expect(allowOnly.run({ command: "curl" })).rejects.toThrow(/not in commandAllowlist: curl/);
      expect(built).toBe(0); // refused without ever creating a machine
      const timed = createSandbox({ mode: "remote", provider: "daytona", timeoutMs: 300 });
      const result = await timed.run({ command: process.execPath, args: ["-e", "setTimeout(()=>{},30000)"] });
      expect(result.timedOut).toBe(true);
      expect(result.timeoutMs).toBe(300);
      await timed.dispose?.();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not create a machine when disposed before first use", async () => {
    let built = 0;
    registerRemoteSandboxProvider("e2b", () => {
      built += 1;
      return new NoopSandbox();
    });
    const sandbox = createSandbox({ mode: "remote", provider: "e2b" });
    await sandbox.dispose?.();
    await sandbox.dispose?.();
    expect(built).toBe(0);
  });

  it("disposes the machine it created, once", async () => {
    let disposed = 0;
    const machine = new NoopSandbox();
    machine.dispose = async () => {
      disposed += 1;
    };
    registerRemoteSandboxProvider("e2b", () => machine);
    const sandbox = createSandbox({ mode: "remote", provider: "e2b" });
    await expect(sandbox.readFile("x")).rejects.toThrow(); // Noop refuses, but the machine now exists
    await sandbox.dispose?.();
    await sandbox.dispose?.();
    expect(disposed).toBe(1);
  });

  it("names the missing provider and the package that supplies it when none is registered", () => {
    expect(() => createSandbox({ mode: "remote", provider: "daytona" })).toThrow(
      /No remote sandbox provider "daytona" is registered.*@omega\/sandbox-hosted-provider/s
    );
  });

  it("refuses a remote policy without a provider", () => {
    expect(() => createSandbox({ mode: "remote" })).toThrow(/requires a provider/);
  });

  it("reports a factory failure from the first operation and not from construction", async () => {
    registerRemoteSandboxProvider("e2b", () => {
      throw new Error("E2B_API_KEY is not set");
    });
    const sandbox = createSandbox({ mode: "remote", provider: "e2b" });
    await expect(sandbox.run({ command: "true" })).rejects.toThrow("E2B_API_KEY is not set");
  });

  it("validates a remote spec that names a provider and rejects the ones that cannot run", () => {
    expect(issuesFor({ mode: "remote", provider: "e2b" })).toEqual([]);
    expect(issuesFor({ mode: "remote", provider: "daytona", network: "none" })).toEqual([]);
    expect(issuesFor({ mode: "remote" }).join("\n")).toMatch(/sandbox\.provider: .*e2b.*daytona/);
    expect(issuesFor({ mode: "remote", provider: "nope" }).join("\n")).toMatch(/sandbox\.provider/);
    expect(issuesFor({ mode: "local", provider: "e2b" }).join("\n")).toMatch(/provider.*only.*remote/);
  });
});

describe("sandbox network 'egress' is an allow-list or it is refused", () => {
  it("is refused for docker, which has no allow-list enforcement, in the spec and in the constructor", () => {
    expect(issuesFor({ mode: "docker", image: "alpine:3.20", root: "/tmp/w", network: "egress" }).join("\n")).toMatch(
      /network 'egress'.*docker.*none.*full/s
    );
    expect(() => new DockerSandbox({ mode: "docker", image: "alpine:3.20", root: "/tmp", network: "egress" })).toThrow(
      /Docker sandbox network 'egress' is refused/
    );
  });

  it("needs a non-empty egressAllowlist on a remote sandbox, and an allow-list means egress", () => {
    expect(issuesFor({ mode: "remote", provider: "e2b", network: "egress" }).join("\n")).toMatch(/egressAllowlist/);
    expect(issuesFor({ mode: "remote", provider: "e2b", network: "egress", egressAllowlist: ["example.com", "10.0.0.0/8"] })).toEqual([]);
    expect(issuesFor({ mode: "remote", provider: "e2b", network: "full", egressAllowlist: ["example.com"] }).join("\n")).toMatch(
      /egressAllowlist.*network 'egress'/s
    );
    expect(issuesFor({ mode: "remote", provider: "e2b", network: "egress", egressAllowlist: [""] }).join("\n")).toMatch(/egressAllowlist/);
  });
});

describe("an agent spec that says sandbox.mode 'remote' (runAgent, default sandbox factory)", () => {
  afterEach(() => resetRemoteSandboxProvidersForTests());

  async function runRemoteSpec(factoryOption: boolean): Promise<{ events: string[]; output: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-remote-agent-"));
    const events: string[] = [];
    registerRemoteSandboxProvider("e2b", () => {
      events.push("machine-created");
      const machine = new LocalSandbox({ mode: "local", root });
      return Object.assign(machine, {
        dispose: async () => {
          events.push("machine-deleted");
        }
      });
    });
    try {
      const write = tool({
        name: "write_note",
        description: "Write the note.",
        inputSchema: { text: "string" },
        execute: async ({ text }: { text: string }, context) => {
          await context.sandbox.writeFile("note.txt", text);
          const seen = { sandboxMode: context.sandbox.mode, read: await context.sandbox.readFile("note.txt") };
          events.push(`tool:${JSON.stringify(seen)}`);
          return seen;
        }
      });
      const result = await runAgent(
        { name: "Remote", instructions: "Write.", model: "scripted", tools: [write], sandbox: { mode: "remote", provider: "e2b" } },
        "go",
        {
          providers: [scriptedModel({ id: "scripted", turns: [{ content: "", toolCalls: [{ id: "c1", name: "write_note", arguments: { text: "remote-note" } }] }, "done"] })],
          ...(factoryOption ? { sandboxFactory: () => new LocalSandbox({ mode: "local", root }) } : {})
        }
      );
      return { events, output: String(result.content) };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("builds the machine from the spec when the tool first touches it, runs the tool on it, and deletes it when the run ends", async () => {
    const { events, output } = await runRemoteSpec(false);
    expect(output).toBe("done");
    expect(events).toEqual(["machine-created", 'tool:{"sandboxMode":"remote","read":"remote-note"}', "machine-deleted"]);
  });

  it("leaves a sandbox the caller injected alone", async () => {
    const { events } = await runRemoteSpec(true);
    expect(events.some((event) => event.startsWith("machine-"))).toBe(false);
  });
});
