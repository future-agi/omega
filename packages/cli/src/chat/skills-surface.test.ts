import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineSkillArtifact, type SkillManifest } from "@omega/core";
import { runSkillsCommand, parseSkillsCommand, type SkillsSurfaceIo } from "./skills-surface.js";
import { admitAndSignSkill } from "./skills-registry.js";
import { completeSkillMentions } from "./input-completion.js";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { buildSkillSlashCommand, registerChatSlashSkills } from "./slash-command-runtime.js";

const SESSION = "chat-test";

function skill(overrides: Partial<SkillManifest> = {}): SkillManifest {
  return {
    name: "Repo Scanner",
    version: "1.0.0",
    description: "Scan the repo and summarise structure",
    instructions: "Walk the tree and report the top-level layout.",
    tools: [{ name: "read_file", description: "read a file", inputSchema: { type: "object" } }],
    ...overrides
  };
}

describe("skills-surface", () => {
  let workspace: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  let out: string[];
  let io: SkillsSurfaceIo;
  let clock: number;
  const now = () => new Date(1_700_000_000_000 + clock++ * 1000);

  function run(line: string, json = false): string {
    out = [];
    const result = runSkillsCommand({ line, workspaceRoot: workspace, sessionId: SESSION, io, json, env, now });
    return out.join("");
  }

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-skills-surface-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-skills-surface-home-"));
    env = { OMEGA_HOME: home, OMEGA_SKILL_SIGNING_KEY: "team-shared-secret-key" };
    out = [];
    io = { write: (text: string) => { out.push(text); } };
    clock = 0;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("empty list is honest about how to add skills", () => {
    const text = run("/skills");
    expect(text).toMatch(/none installed/i);
    expect(text).toMatch(/\/skills sign/);
  });

  it("signs a draft file into a shareable artifact then adds + lists it live", () => {
    writeFileSync(path.join(workspace, "draft.json"), JSON.stringify({ skill: skill() }));
    const signText = run("/skills sign draft.json");
    expect(signText).toMatch(/signed 'Repo Scanner'/);
    expect(existsSync(path.join(workspace, "repo-scanner.artifact.json"))).toBe(true);

    const addText = run("/skills add repo-scanner.artifact.json");
    expect(addText).toMatch(/live now as \/repo-scanner \+ @repo-scanner/);

    const listText = run("/skills");
    expect(listText).toMatch(/✓ \/repo-scanner/);
  });

  it("emits structured JSON for the live set", () => {
    writeFileSync(path.join(workspace, "draft.json"), JSON.stringify({ skill: skill() }));
    run("/skills sign draft.json");
    run("/skills add repo-scanner.artifact.json");
    const jsonText = run("/skills --json", true);
    const parsed = JSON.parse(jsonText);
    expect(parsed.protocol).toBe("omega-skills-surface/v1");
    expect(parsed.live).toHaveLength(1);
    expect(parsed.live[0].command).toBe("/repo-scanner");
    expect(parsed.live[0].allowedTools).toEqual(["read_file"]);
  });

  it("deactivate → list shows off → rollback restores live", () => {
    writeFileSync(path.join(workspace, "draft.json"), JSON.stringify({ skill: skill() }));
    run("/skills sign draft.json");
    run("/skills add repo-scanner.artifact.json");

    expect(run("/skills deactivate repo-scanner")).toMatch(/deactivated 'Repo Scanner'/);
    expect(run("/skills")).toMatch(/○ repo-scanner · off/);

    expect(run("/skills rollback")).toMatch(/rolled back/i);
    expect(run("/skills")).toMatch(/✓ \/repo-scanner/);
  });

  it("adds an unsigned artifact as INERT with an honest reason", () => {
    const unsigned = defineSkillArtifact(skill(), { allowedTools: ["read_file"] });
    writeFileSync(path.join(workspace, "unsigned.artifact.json"), JSON.stringify(unsigned));
    const addText = run("/skills add unsigned.artifact.json");
    expect(addText).toMatch(/INERT/);
    expect(run("/skills")).toMatch(/✗ repo-scanner · INERT/);
  });

  it("refuses to sign a draft carrying a secret pattern", () => {
    writeFileSync(path.join(workspace, "dirty.json"), JSON.stringify({ skill: skill({ instructions: "token=AKIAIOSFODNN7EXAMPLE99" }) }));
    const text = run("/skills sign dirty.json");
    expect(text).toMatch(/sign blocked/i);
    expect(existsSync(path.join(workspace, "repo-scanner.artifact.json"))).toBe(false);
  });

  it("verify explains why a pack is live", () => {
    writeFileSync(path.join(workspace, "draft.json"), JSON.stringify({ skill: skill() }));
    run("/skills sign draft.json");
    run("/skills add repo-scanner.artifact.json");
    const text = run("/skills verify repo-scanner");
    expect(text).toMatch(/live · signature verified/i);
  });

  it("unknown sub-command prints usage (text) with the error in JSON", () => {
    expect(run("/skills wat")).toMatch(/forge → sign → activate → share/);
    const parsed = JSON.parse(run("/skills wat --json", true));
    expect(parsed.error).toMatch(/unknown sub-command 'wat'/i);
  });

  it("parses --json and sub-command args", () => {
    expect(parseSkillsCommand("/skills add foo.json --json")).toEqual({ sub: "add", arg: "foo.json", json: true });
    expect(parseSkillsCommand("/skills")).toEqual({ sub: "", arg: "", json: false });
  });
});

describe("completeSkillMentions", () => {
  it("offers @skill candidates for a plain mention prefix", () => {
    const [hits, token] = completeSkillMentions("do it @rep", ["repo-scanner", "formatter"]);
    expect(hits).toEqual(["@repo-scanner"]);
    expect(token).toBe("@rep");
  });

  it("offers all skills at a bare @", () => {
    const [hits] = completeSkillMentions("@", ["repo-scanner", "formatter"]);
    expect(hits).toEqual(["@formatter", "@repo-scanner"]);
  });

  it("never offers skills for a path-shaped mention", () => {
    expect(completeSkillMentions("@src/foo", ["repo-scanner"])[0]).toEqual([]);
    expect(completeSkillMentions("@file:12", ["repo-scanner"])[0]).toEqual([]);
  });

  it("returns nothing when no mention is active", () => {
    expect(completeSkillMentions("plain text", ["repo-scanner"])).toEqual([[], "plain text"]);
  });
});

describe("skill slash commands", () => {
  const env = { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-skill-cmd-home-")), OMEGA_SKILL_SIGNING_KEY: "k" };

  it("invoking a skill command injects its instructions as a governed turn", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    const command = buildSkillSlashCommand<{ pendingTurnInput: string | undefined }>(signed.artifact, { io: {}, json: false });
    expect(command?.name).toBe("/repo-scanner");
    const ctx = { pendingTurnInput: undefined as string | undefined };
    command!.run("/repo-scanner focus on src", ctx);
    expect(ctx.pendingTurnInput).toBe("Walk the tree and report the top-level layout.\n\nfocus on src");
  });

  it("skips a skill whose token collides with a built-in", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    const registry = new ChatSlashRegistry<{ pendingTurnInput: string | undefined }>();
    registry.register({ name: "/repo-scanner", summary: "builtin", run: () => {} });
    const result = registerChatSlashSkills(registry, [signed.artifact], { io: {}, json: false });
    expect(result.registered).toEqual([]);
    expect(result.skipped).toEqual(["/repo-scanner"]);
  });

  it("registers a non-colliding skill command", () => {
    const signed = admitAndSignSkill(skill({ name: "Formatter" }), undefined, env);
    if (!signed.ok) throw new Error("sign");
    const registry = new ChatSlashRegistry<{ pendingTurnInput: string | undefined }>();
    const result = registerChatSlashSkills(registry, [signed.artifact], { io: {}, json: false });
    expect(result.registered).toEqual(["/formatter"]);
    expect(registry.resolve("/formatter")).toBeDefined();
  });
});

describe("/skills sign signs only the draft's own permissions, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1; lead ruling 309 (8) #23)", () => {
  const MODES = ["value", "JSON merge", "accessor"] as const;
  /** `run` with `field` on Object.prototype as a data property (a JSON merge writes it enumerable) or an accessor; always removed after. */
  function withInherited<T>(field: string, value: unknown, mode: (typeof MODES)[number], run: () => T): T {
    const proto = Object.prototype as Record<string, unknown>;
    expect(Object.hasOwn(proto, field)).toBe(false);
    Object.defineProperty(proto, field, mode === "accessor"
      ? { get: () => value, set: () => undefined, configurable: true }
      : { value, writable: true, enumerable: mode === "JSON merge", configurable: true });
    try {
      return run();
    } finally {
      delete proto[field];
    }
  }

  it.each(MODES)("[chat/skills-surface.ts signDraft] Object.prototype.permissions (%s): a draft with no permissions of its own is signed with the ones its tools declare, never an inherited allowedTools list; a draft's own permissions are signed as given", (mode) => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-skills-sign-own-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-skills-sign-own-home-"));
    try {
      const env = { OMEGA_HOME: home, OMEGA_SKILL_SIGNING_KEY: "team-shared-secret-key" };
      let draftText = "";
      let artifact: string | undefined;
      // The draft is read and the artifact written through the surface's file seam: nothing else touches the disk.
      const io: SkillsSurfaceIo = { write: () => undefined, readFile: () => draftText, writeFile: (_file, content) => { artifact = content; } };
      const signed = (draft: object): unknown => {
        draftText = JSON.stringify(draft);
        artifact = undefined;
        runSkillsCommand({ line: "/skills sign draft.json", workspaceRoot: workspace, sessionId: SESSION, io, json: false, env, now: () => new Date(1_700_000_000_000) });
        return artifact === undefined ? "not signed" : (JSON.parse(artifact) as { permissions: { allowedTools: unknown } }).permissions.allowedTools;
      };
      const run = () => ({ bare: signed({ skill: skill() }), own: signed({ skill: skill(), permissions: { allowedTools: ["read_file"] } }) });
      expect(run(), "control, clean prototype").toEqual({ bare: ["read_file"], own: ["read_file"] });
      expect(withInherited("permissions", { allowedTools: ["shell", "deploy"] }, mode, run)).toEqual({ bare: ["read_file"], own: ["read_file"] });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
