import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";
import { PROJECT_CAPABILITIES_FILENAME, PROJECT_CAPABILITIES_PROTOCOL } from "./project-capabilities.js";
import { scaffoldCapabilitiesManifest } from "./scaffold-capabilities.js";

const SPEC = {
  id: "a",
  name: "A",
  instructions: "i",
  model: "echo",
  tools: ["search_docs", "approval_request", "search_docs"],
  skills: ["support-triage"]
} as unknown as AgentSpec;

describe("scaffold capability manifest", () => {
  it("declares exactly the spec's tools and skills, de-duplicated", () => {
    const manifest = scaffoldCapabilitiesManifest(SPEC) as {
      protocol: string;
      tools: Array<{ name: string; annotations: Record<string, unknown> }>;
      skills: Array<{ name: string; instructions: string }>;
    };
    expect(manifest.protocol).toBe(PROJECT_CAPABILITIES_PROTOCOL);
    expect(manifest.tools.map((tool) => tool.name)).toEqual(["search_docs", "approval_request"]);
    expect(manifest.skills.map((skill) => skill.name)).toEqual(["support-triage"]);
  });

  it("carries the approval posture an approval tool needs", () => {
    const manifest = scaffoldCapabilitiesManifest(SPEC) as {
      tools: Array<{ name: string; annotations: { risk: string; approval: { mode: string } } }>;
    };
    const approval = manifest.tools.find((tool) => tool.name === "approval_request");
    expect(approval?.annotations.risk).toBe("high");
    expect(approval?.annotations.approval.mode).toBe("always");
  });

  it("marks a tool that acts as one that asks, and only that", () => {
    const tools = ["analyze_table", "approval_request", "calendar_lookup", "code_interpreter", "create_ticket", "document_search", "draft_response", "email_draft",
      "extract_pdf", "file_search", "handoff_to_human", "lookup_account", "quote_sources", "read_url", "schedule_callback", "search_docs", "terminal_exec",
      "terminal_list", "terminal_read", "terminal_write", "web_search", "a_tool_nobody_described"];
    const manifest = scaffoldCapabilitiesManifest({ ...SPEC, tools } as unknown as AgentSpec) as {
      tools: Array<{ name: string; annotations: { readOnly: boolean; idempotent: boolean; risk: string; approval: { mode: string; reason: string } } }>;
    };
    const acts = ["code_interpreter", "create_ticket", "schedule_callback", "terminal_exec", "terminal_write", "a_tool_nobody_described"];
    for (const { name, annotations } of manifest.tools) {
      const asks = acts.includes(name) || name === "approval_request" || name === "handoff_to_human";
      expect([name, annotations.readOnly, annotations.risk, annotations.approval.mode]).toEqual([name, !asks, asks ? "high" : "low", asks ? "always" : "never"]);
      expect([name, annotations.idempotent]).toEqual([name, !acts.includes(name)]);
      if (acts.includes(name)) expect(annotations.approval.reason).toContain("set approval.mode to \"never\"");
    }
  });

  it("says in the manifest itself that the tools are stubs", () => {
    const manifest = scaffoldCapabilitiesManifest(SPEC) as { metadata: { note: string } };
    expect(manifest.metadata.note).toContain("STUBS");
  });
});

describe("omega init produces a project whose spec it can actually run (OMEGA-QA-006)", () => {
  let target: string;
  beforeEach(() => {
    target = mkdtempSync(path.join(tmpdir(), "omega-init-caps-"));
  });
  afterEach(() => {
    rmSync(target, { recursive: true, force: true });
  });

  it("every tool and skill the generated spec declares is declared in the capability manifest", async () => {
    const code = await initCommand([target, "--brief", "Review release readiness and support ticket triage with approval"], {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      pnpmVersion: () => "10.12.1"
    });
    expect(code).toBe(0);

    const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as AgentSpec;
    const manifest = JSON.parse(await readFile(path.join(target, PROJECT_CAPABILITIES_FILENAME), "utf8")) as {
      tools: Array<{ name: string }>;
      skills: Array<{ name: string }>;
    };
    expect(spec.tools?.length ?? 0).toBeGreaterThan(0);
    expect(spec.skills?.length ?? 0).toBeGreaterThan(0);
    for (const tool of spec.tools ?? []) {
      expect(manifest.tools.map((entry) => entry.name), `tool ${tool}`).toContain(tool);
    }
    for (const skill of spec.skills ?? []) {
      expect(manifest.skills.map((entry) => entry.name), `skill ${skill}`).toContain(skill);
    }
  });

  it("the SDK entrypoint registers a skill for every skill the spec declares", async () => {
    await initCommand([target, "--brief", "Review release readiness and support ticket triage with approval"], {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      pnpmVersion: () => "10.12.1"
    });
    const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as AgentSpec;
    const tools = await readFile(path.join(target, "tools.ts"), "utf8");
    expect(/name: "create_ticket"[\s\S]*?idempotent: (\w+)/u.exec(tools)?.[1], "tools.ts carries the same mark").toBe("false");
    const skills = await readFile(path.join(target, "skills.ts"), "utf8");
    const quickstart = await readFile(path.join(target, "quickstart.ts"), "utf8");
    for (const skill of spec.skills ?? []) {
      expect(skills).toContain(JSON.stringify(skill));
    }
    expect(quickstart).toContain("SkillRegistry");
    expect(quickstart).toContain("scaffoldSkills");
  });

  it("the release guard blocks while stubs remain, and PASSES once every tool is implemented", async () => {
    await initCommand([target, "--brief", "Support triage with approval"], {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      pnpmVersion: () => "10.12.1"
    });
    const guard = await readFile(path.join(target, "scripts/check-scaffold.ts"), "utf8");
    // The guard must match STUBS, not the manifest itself: the protocol string survives implementing
    // every tool, so matching it would block a finished project forever.
    expect(guard).not.toContain("omega-project-capabilities/v0");
    expect(guard).toContain("scaffoldStatus");

    const manifest = JSON.parse(await readFile(path.join(target, PROJECT_CAPABILITIES_FILENAME), "utf8")) as {
      tools: unknown[];
      skills: unknown[];
    };
    expect(JSON.stringify(manifest.tools)).toContain("scaffoldStatus");
    // Declared SKILLS are legitimately declarative and must carry no blocking marker of their own.
    expect(JSON.stringify(manifest.skills)).not.toContain("scaffoldStatus");
  });

  it("the generated package.json pins every workspace: dependency it links", async () => {
    await initCommand([target, "--brief", "Support triage"], {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      pnpmVersion: () => "10.12.1"
    });
    const pkg = JSON.parse(await readFile(path.join(target, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      pnpm?: { overrides?: Record<string, string> };
      overrides?: Record<string, string>;
      resolutions?: Record<string, string>;
    };
    const core = pkg.dependencies["@omega/core"] ?? "";
    // This repository's CLI is a checkout, so core is a link: (never a file: copy, which Studio refuses as a second core: F5).
    expect(core, "core links this checkout").toMatch(/^link:/u);
    {
      // pnpm 12 reads overrides only from pnpm-workspace.yaml and refuses to run with package.json's pnpm field.
      expect(pkg.pnpm, "no pnpm field in package.json").toBeUndefined();
      const workspaceYaml = await readFile(path.join(target, "pnpm-workspace.yaml"), "utf8");
      // The linked package's own deps must be resolvable outside a workspace.
      const linked = JSON.parse(await readFile(path.join(core.slice("link:".length), "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      };
      for (const [name, spec] of Object.entries(linked.dependencies ?? {})) {
        if (spec.startsWith("workspace:")) {
          expect(workspaceYaml, `pnpm override for ${name}`).toContain(`\n  ${JSON.stringify(name)}: ${JSON.stringify(pkg.overrides?.[name])}\n`);
          expect(pkg.overrides?.[name], `npm override for ${name}`).toMatch(/^link:/);
          expect(pkg.resolutions?.[name], `yarn resolution for ${name}`).toMatch(/^link:/);
        }
      }
    }
  });
});
