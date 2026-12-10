import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FilePromptRegistry,
  InMemoryMemoryStore,
  InMemoryPromptRegistry,
  InMemoryTraceSink,
  createOmega,
  type ModelProvider,
  type ModelResponse,
  applyPromptVersionToAgentSpec,
  createPromptVersionFromAgentSpec,
  diffPromptVersions,
  promptVersionDiffToJson,
  promptVersionToJson,
  filterContextVersionRecords,
  renderPromptVersion,
  type ContextVersionRecord
} from "./index.js";
import type { AgentSpec } from "./types.js";

const agent: AgentSpec = {
  id: "agent_prompt_test",
  name: "Prompt Test Agent",
  instructions: "Answer {{tenant}} in a {{tone}} tone. Limit {{limit}}. Escalate {{escalate}}. Config {{config}}.",
  model: "echo",
  version: "2026.05.23",
  tools: ["terminal_exec"],
  skills: ["review"],
  memory: {
    enabled: true,
    scopes: ["workspace", "agent"]
  },
  learning: {
    mode: "candidate"
  },
  sandbox: {
    mode: "docker",
    network: "none"
  }
};

describe("PromptRegistry", () => {
  it("creates typed prompt versions from agent specs, renders values, and diffs changes", async () => {
    const registry = new InMemoryPromptRegistry();
    const first = await registry.createVersion({
      ...createPromptVersionFromAgentSpec(agent, { tags: ["release"] }),
      variables: [
        { name: "tenant", type: "string", required: true },
        { name: "tone", type: "string", defaultValue: "concise" },
        { name: "limit", type: "number", defaultValue: 3 },
        { name: "escalate", type: "boolean", defaultValue: false },
        { name: "config", type: "json", defaultValue: { mode: "safe" } }
      ]
    });

    expect(first).toMatchObject({
      promptId: "agent:agent_prompt_test:instructions",
      version: 1,
      role: "system",
      tags: ["agent-instructions", "release"]
    });
    expect(first.fingerprint).toHaveLength(64);
    expect(promptVersionToJson(first)).toMatchObject({
      variables: expect.arrayContaining([
        expect.objectContaining({ name: "tenant", type: "string", required: true }),
        expect.objectContaining({ name: "limit", type: "number", defaultValue: 3 })
      ])
    });

    const rendered = renderPromptVersion(first, {
      tenant: "Future AGI",
      limit: "5",
      escalate: "true",
      config: "{\"mode\":\"strict\"}"
    });
    expect(rendered.rendered).toBe("Answer Future AGI in a concise tone. Limit 5. Escalate true. Config {\"mode\":\"strict\"}.");
    expect(rendered.values).toMatchObject({
      tenant: "Future AGI",
      tone: "concise",
      limit: 5,
      escalate: true,
      config: { mode: "strict" }
    });
    expect(rendered.defaultedVariables).toEqual(["tone"]);
    expect(() => renderPromptVersion(first, { tone: "brief" })).toThrow("Missing required prompt variables: tenant");

    const second = await registry.createVersion({
      promptId: first.promptId,
      name: first.name,
      role: first.role,
      template: `${first.template}\nNever skip release gates.`,
      model: "omega-reasoner",
      variables: first.variables,
      tags: ["release", "safety"]
    });
    expect(second.version).toBe(2);
    expect(second.previousVersionId).toBe(first.id);

    const diff = diffPromptVersions(first, second);
    expect(diff.changed).toBe(true);
    expect(promptVersionDiffToJson(diff).changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "$.template", status: "changed" }),
        expect.objectContaining({ path: "$.model", status: "changed" })
      ])
    );

    const updatedAgent = applyPromptVersionToAgentSpec(agent, second);
    expect(updatedAgent.instructions).toContain("Never skip release gates.");
    expect(updatedAgent.model).toBe("omega-reasoner");
    expect(updatedAgent.metadata).toMatchObject({
      promptVersionId: second.id,
      promptId: second.promptId,
      promptFingerprint: second.fingerprint
    });
  });

  it("persists file-backed prompt history and returns latest filtered versions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prompts-"));
    const storePath = path.join(tmp, "prompts.json");
    try {
      const store = new FilePromptRegistry(storePath);
      const first = await store.createVersion({
        name: "Support triage",
        template: "Classify {{ticket}}.",
        tags: ["support"]
      });
      const second = await store.createVersion({
        promptId: first.promptId,
        name: "Support triage",
        template: "Classify {{ticket}} and cite policy.",
        tags: ["support", "release"]
      });

      const loaded = new FilePromptRegistry(storePath);
      expect((await loaded.latestVersion(first.promptId))?.id).toBe(second.id);
      expect(await loaded.listVersions({ promptId: first.promptId, tag: "support" })).toHaveLength(2);
      expect(await loaded.listVersions({ tag: "release" })).toMatchObject([{ id: second.id }]);
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        versions: [expect.objectContaining({ id: first.id }), expect.objectContaining({ id: second.id })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps a second registry's versions when two registries share one file (W-006)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prompts-shared-"));
    const storePath = path.join(tmp, "prompts.json");
    try {
      const a = new FilePromptRegistry(storePath);
      const pV1 = await a.createVersion({ promptId: "p", name: "P", template: "p one" });
      const b = new FilePromptRegistry(storePath);
      const pV2 = await b.createVersion({ promptId: "p", name: "P", template: "p two" });
      // A still holds the file as it was before B wrote. Rewriting from that snapshot erased p v2.
      const qV1 = await a.createVersion({ promptId: "q", name: "Q", template: "q one" });

      expect(pV2.version).toBe(2);
      expect((await a.latestVersion("p"))?.id).toBe(pV2.id);
      const fresh = await new FilePromptRegistry(storePath).listVersions();
      expect(fresh.map((version) => [version.promptId, version.version, version.id])).toEqual([
        ["p", 1, pV1.id],
        ["p", 2, pV2.id],
        ["q", 1, qV1.id]
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("gives every process its own version number when several write one prompt at once (W-006)", async () => {
    // Four OS processes each open the registry, read it (holding the empty snapshot a long-lived
    // process would hold), wait at a gate file, then all create a version of the SAME prompt. Without
    // a cross-process lock and a fresh read inside it, every writer computes version 1 and the last
    // rename wins, so three of the four versions vanish.
    const writers = 4;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prompts-race-"));
    const storePath = path.join(tmp, "prompts.json");
    const gatePath = path.join(tmp, "go");
    const moduleUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "prompts.ts")).href;
    const childScript = `
      import { existsSync } from "node:fs";
      const { FilePromptRegistry } = await import(${JSON.stringify(moduleUrl)});
      const registry = new FilePromptRegistry(process.env.OMEGA_RACE_STORE);
      await registry.listVersions();
      process.stdout.write("READY\\n");
      while (!existsSync(process.env.OMEGA_RACE_GATE)) await new Promise((resolve) => setTimeout(resolve, 2));
      await registry.createVersion({ promptId: "shared", name: "Shared", template: "writer " + process.env.OMEGA_RACE_ID });
      process.stdout.write("SAVED\\n");
    `;
    try {
      const children = Array.from({ length: writers }, (_, index) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
          cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
          env: { ...process.env, OMEGA_RACE_STORE: storePath, OMEGA_RACE_GATE: gatePath, OMEGA_RACE_ID: String(index) },
          stdio: ["ignore", "pipe", "pipe"]
        });
        const io = { out: "", err: "" };
        child.stdout.on("data", (chunk) => {
          io.out += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          io.err += String(chunk);
        });
        const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)));
        return { child, io, exited };
      });
      const readyBy = Date.now() + 60_000;
      while (!children.every(({ io }) => io.out.includes("READY"))) {
        if (Date.now() > readyBy || children.some(({ child }) => child.exitCode !== null)) {
          children.forEach(({ child }) => child.kill("SIGKILL"));
          throw new Error(`writers never reached the gate: ${JSON.stringify(children.map(({ io }) => io.err))}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await writeFile(gatePath, "go\n");
      const codes = await Promise.all(children.map(({ exited }) => exited));

      expect(codes, JSON.stringify(children.map(({ io }) => io.err))).toEqual(Array.from({ length: writers }, () => 0));
      const versions = await new FilePromptRegistry(storePath).listVersions("shared");
      expect(versions.map((version) => version.version)).toEqual([1, 2, 3, 4]);
      expect(versions.map((version) => version.template).sort()).toEqual(["writer 0", "writer 1", "writer 2", "writer 3"]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("a run records its prompt version", () => {
  it("puts the prompt version id, prompt id, fingerprint and agent version on run.started and RunOutput.metadata", async () => {
    const registry = new InMemoryPromptRegistry();
    const version = await registry.createVersion({
      promptId: "support-triage",
      name: "Support triage",
      template: "Triage the ticket.",
      label: "triage-v1"
    });
    const provider: ModelProvider = {
      id: "scripted-prompt-version",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "triaged" };
      }
    };
    const spec = applyPromptVersionToAgentSpec(
      { id: "triage", name: "Triage", instructions: "old", model: provider.id },
      version
    );
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [provider], memory: new InMemoryMemoryStore(), trace, agents: [spec], defaultAgent: "triage" });
    const output = await app.run("Ticket 42: cannot log in.");

    const expected = {
      agentVersion: "triage-v1",
      promptVersionId: version.id,
      promptId: "support-triage",
      promptFingerprint: version.fingerprint
    };
    expect(output.metadata).toMatchObject(expected);
    const started = trace.events.find((event) => event.kind === "run.started");
    expect(started?.data).toMatchObject({ agentId: "triage", ...expected });
  });

  it("adds no prompt fields for an agent that was not built from a prompt version", async () => {
    const provider: ModelProvider = {
      id: "scripted-plain",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "ok" };
      }
    };
    const trace = new InMemoryTraceSink();
    const app = createOmega({
      providers: [provider],
      memory: new InMemoryMemoryStore(),
      trace,
      agents: [{ id: "plain", name: "Plain", instructions: "x", model: provider.id }],
      defaultAgent: "plain"
    });
    const output = await app.run("hi");
    expect(output.metadata).not.toHaveProperty("promptVersionId");
    expect(trace.events.find((event) => event.kind === "run.started")?.data).toEqual({ agentId: "plain", agentName: "Plain", sessionId: output.sessionId });
  });

  it("records no agentName on run.started for an agent whose name is inherited rather than its own", async () => {
    const provider: ModelProvider = {
      id: "scripted-inherited-name",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "ok" };
      }
    };
    const trace = new InMemoryTraceSink();
    const agent = Object.assign(Object.create({ name: "Inherited" }) as AgentSpec, { id: "unnamed", instructions: "x", model: provider.id });
    const app = createOmega({ providers: [provider], memory: new InMemoryMemoryStore(), trace, agents: [agent], defaultAgent: "unnamed" });
    const output = await app.run("hi");
    const started = trace.events.find((event) => event.kind === "run.started")?.data;
    expect(started).toEqual({ agentId: "unnamed", sessionId: output.sessionId });
    expect(started).not.toHaveProperty("agentName");
  });
});

describe("version list limits", () => {
  it("returns no records for a limit of 0 or below, and the newest n for a positive limit", async () => {
    const registry = new InMemoryPromptRegistry();
    for (const template of ["Triage {{ticket}}.", "Triage {{ticket}} politely.", "Triage {{ticket}} in one line."]) {
      await registry.createVersion({ promptId: "support-triage", name: "Support triage", template });
    }
    expect((await registry.listVersions({ promptId: "support-triage", limit: 0 })).length).toBe(0);
    expect((await registry.listVersions({ promptId: "support-triage", limit: -2 })).length).toBe(0);
    expect((await registry.listVersions({ promptId: "support-triage", limit: 0.5 })).length).toBe(0);
    const newest = await registry.listVersions({ promptId: "support-triage", limit: 2 });
    expect(newest.map((version) => version.version)).toEqual([2, 3]);

    const records = ["a", "b", "c"].map((id, n) =>
      ({ id, capturedAt: `2026-09-2${n}T09:00:00.000Z` }) as unknown as ContextVersionRecord);
    expect(filterContextVersionRecords(records, { limit: 0 })).toEqual([]);
    expect(filterContextVersionRecords(records, { limit: -2 })).toEqual([]);
    expect(filterContextVersionRecords(records, { limit: 1 }).map((record) => record.id)).toEqual(["c"]);
  });
});
