import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { observationMapper, type OmegaAgentObservation } from "./observe.js";
import { hostedSandboxBackend, type HostedSandboxBackendLike } from "./sandbox-hosted.js";
import type { OmegaAgentEvent, OmegaAgentHandle } from "./types.js";

const dirs: string[] = [];
const forms = ["absolute", "relative", "tilde"] as const;
type PathForm = typeof forms[number];
const profiles = [
  { file: "aws-profile.ini", marker: "oa-defaults-001-synthetic-profile" },
  { file: "out/aws-config.ini", marker: "oa-defaults-001-synthetic-config" }
] as const;
const googleMarker = "oa-defaults-001-synthetic-google";
const plain = "ordinary workspace text\n";

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-aws-profile-")));
  dirs.push(root);
  await mkdir(path.join(root, "out"));
  for (const { file, marker } of profiles) {
    // Deliberately synthetic profile values, never provider-resolved or sent over a network.
    await writeFile(path.join(root, file), `[default]\naws_access_key_id = synthetic-access-only\naws_secret_access_key = ${marker}\n`);
  }
  await writeFile(path.join(root, "auth.json"), googleMarker);
  await writeFile(path.join(root, "readme.txt"), plain);
  return root;
}

function configuredEnv(root: string, form: PathForm) {
  const configured = (file: string): string => form === "tilde" ? `~/${file}`
    : form === "relative" ? path.relative(process.cwd(), path.join(root, file)) : path.join(root, file);
  return {
    HOME: root,
    AWS_SHARED_CREDENTIALS_FILE: configured(profiles[0].file),
    AWS_CONFIG_FILE: configured(profiles[1].file),
    GOOGLE_APPLICATION_CREDENTIALS: path.join(root, "auth.json")
  };
}

async function collect(handle: OmegaAgentHandle) {
  const events: OmegaAgentEvent[] = [];
  const observations: OmegaAgentObservation[] = [];
  // This is the same mapper used by observeOmegaAgent, applied to the very same raw stream.
  const mapper = observationMapper();
  try {
    for await (const event of handle.stream("Execute the requested fixture calls.")) {
      events.push(event);
      observations.push(...mapper.map(event));
    }
  } finally {
    await handle.close();
  }
  const results = events.filter((event): event is Extract<OmegaAgentEvent, { type: "tool-result" }> => event.type === "tool-result");
  return { events, observations, results };
}

const readCalls = (files: readonly string[]) => files.map((file, index) => ({
  id: `read-${index}`, name: "file_read", arguments: { path: file }
}));

describe("OA-DEFAULTS-001 configured AWS profile protection", () => {
  it.each(forms)("refuses %s AWS profile reads before raw stream and observation content", async (form) => {
    const root = await fixture();
    const env = configuredEnv(root, form), before = { ...env };
    const provider = scriptedModel({ turns: [
      { toolCalls: readCalls([...profiles.map(({ file }) => file), "auth.json", "readme.txt"]) }, "Complete."
    ] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", env });
    const { events, observations, results } = await collect(handle);
    expect(results).toHaveLength(4);
    expect(events.filter((event) => event.type === "approval")).toEqual([]);
    expect(results).toContainEqual(expect.objectContaining({
      ok: true, result: expect.objectContaining({ id: "read-3" })
    }));
    for (const id of ["read-0", "read-1", "read-2"]) {
      expect(results).toContainEqual(expect.objectContaining({
        ok: false, result: expect.objectContaining({ id, error: expect.stringMatching(/Protected workspace path refused/) })
      }));
    }
    expect(observations.filter((observation) => observation.kind === "tool.finished")).toHaveLength(4);
    for (const marker of [...profiles.map((profile) => profile.marker), googleMarker]) {
      expect(JSON.stringify(events)).not.toContain(marker);
      expect(JSON.stringify(observations)).not.toContain(marker);
    }
    expect(env).toEqual(before);
  });

  it.each(forms)("omits %s AWS profiles from source and output snapshots before hosted upload", async (form) => {
    const root = await fixture();
    const uploaded = new Map<string, Uint8Array>();
    const scripts: string[] = [], approvals: string[] = [];
    let created = 0, removed = 0;
    // The real hosted adapter runs, but its service is entirely in-memory: no SDK, shell or network.
    const hosted: HostedSandboxBackendLike = {
      service: "synthetic", networkBlocked: true,
      async create() { created++; return "fixture-sandbox"; },
      async run(_id, request) {
        scripts.push(request.script);
        return { exitCode: 0, output: request.script.startsWith("mkdir -p") ? "" : "__OMEGA_EXIT__ 0\n" };
      },
      async writeFile(_id, file, bytes) { uploaded.set(file, new Uint8Array(bytes)); },
      async readFile() { throw new Error("The fixture command produces no output files"); },
      async remove() { removed++; }
    };
    const provider = scriptedModel({ turns: [
      { toolCalls: [{ id: "shell", name: "sandbox_shell", arguments: { command: "ls" } }] }, "Complete."
    ] });
    const handle = await createOmegaAgent({
      provider, workspaceRoot: root, persistence: "ephemeral", env: configuredEnv(root, form),
      approval: (request) => { approvals.push(request.toolName); return true; },
      sandbox: { backend: hostedSandboxBackend(hosted), outputDir: "out" }
    });
    const { results } = await collect(handle);
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(true);
    expect(approvals).toEqual(["sandbox_shell"]);
    expect(created).toBe(1);
    expect(removed).toBe(1);
    expect(scripts).toHaveLength(2);
    const remote = "/tmp/omega-agents-workspace";
    expect(new TextDecoder().decode(uploaded.get(`${remote}/readme.txt`))).toBe(plain);
    expect(uploaded.has(`${remote}/auth.json`)).toBe(false);
    for (const { file } of profiles) expect(uploaded.has(`${remote}/${file}`)).toBe(false);
    const uploadedText = [...uploaded.values()].map((bytes) => new TextDecoder().decode(bytes)).join("\n");
    for (const { marker } of profiles) expect(uploadedText).not.toContain(marker);
  });

  it("keeps same-name workspace files readable when configured AWS profiles are outside the workspace", async () => {
    const root = await fixture(), outside = await fixture();
    const provider = scriptedModel({ turns: [{ toolCalls: readCalls(profiles.map(({ file }) => file)) }, "Complete."] });
    const handle = await createOmegaAgent({
      provider, workspaceRoot: root, persistence: "ephemeral", env: configuredEnv(outside, "absolute")
    });
    const { results } = await collect(handle);
    expect(results).toHaveLength(2);
    expect(results.every((event) => event.ok)).toBe(true);
    for (const { marker } of profiles) expect(JSON.stringify(results)).toContain(marker);
  });
});
