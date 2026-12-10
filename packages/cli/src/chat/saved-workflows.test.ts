import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

// SUB-4: saved workflows (.omega/workflows/*.workflow.json) load as /<name> chat commands.
const load = () => import("./saved-workflows.js");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dir(prefix: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

function workflowJson(id: string, name = `Fixture ${id}`): string {
  return JSON.stringify({
    id,
    name,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "final", kind: "output", config: { inputFrom: "input" } }
    ],
    edges: [{ id: "input-final", source: "input", target: "final" }]
  });
}

const none = () => false;

/** The operator trusted this workspace: an undecided directory runs reduced and admits no workspace workflow. */
function trust(root: string, home: string): void {
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
}

describe("saved workflows loader", { timeout: 120_000 }, () => {
  it("loads .omega/workflows/*.workflow.json as /<name> commands", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-sw-home-");
    const root = dir("omega-sw-ws-", {
      ".omega/workflows/release-notes.workflow.json": workflowJson("release-notes", "Release notes"),
      ".omega/workflows/notes.txt": "ignored",
      ".omega/workflows/triage.json": workflowJson("triage")
    });
    trust(root, home);
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home } });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/release-notes"]);
    expect(loaded.accepted[0]).toMatchObject({
      name: "release-notes",
      scope: "workspace",
      path: path.join(root, ".omega", "workflows", "release-notes.workflow.json"),
      summary: "workflow: Release notes (workspace)"
    });
    expect(loaded.accepted[0]!.workflow.id).toBe("release-notes");
  });

  it("user-scope workflows load with lower precedence than the workspace", async () => {
    const { loadSavedWorkflows, userWorkflowsDir } = await load();
    const home = dir("omega-sw-home-", {
      "workflows/release-notes.workflow.json": workflowJson("user-release", "User release"),
      "workflows/standup.workflow.json": workflowJson("standup", "Standup")
    });
    expect(userWorkflowsDir({ OMEGA_HOME: home })).toBe(path.join(home, "workflows"));
    const root = dir("omega-sw-ws-", {
      ".omega/workflows/release-notes.workflow.json": workflowJson("ws-release", "Workspace release")
    });
    trust(root, home);
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home } });
    const byCommand = Object.fromEntries(loaded.accepted.map((entry) => [entry.command, entry]));
    expect(Object.keys(byCommand).sort()).toEqual(["/release-notes", "/standup"]);
    expect(byCommand["/release-notes"]).toMatchObject({ scope: "workspace", summary: "workflow: Workspace release (workspace)" });
    expect(byCommand["/standup"]).toMatchObject({ scope: "user", summary: "workflow: Standup (user)" });
    expect(loaded.notes).toContainEqual(expect.objectContaining({
      reason: "shadowed_by_workspace",
      path: path.join(home, "workflows", "release-notes.workflow.json")
    }));
  });

  it("a reduced directory admits no workspace workflow but keeps user-scope ones", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-sw-home-", { "workflows/standup.workflow.json": workflowJson("standup") });
    const root = dir("omega-sw-ws-", { ".omega/workflows/release-notes.workflow.json": workflowJson("release-notes") });
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    trust(root, home);
    expect(loadSavedWorkflows(root, none, { env }).accepted.map((entry) => entry.command).sort()).toEqual(["/release-notes", "/standup"]);
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "reduced", sessionId: "fixture-session-1", env });
    const reduced = loadSavedWorkflows(root, none, { env });
    expect(reduced.accepted.map((entry) => entry.command)).toEqual(["/standup"]);
    expect(reduced.notes).toContainEqual(expect.objectContaining({ reason: "directory_reduced" }));
  });

  it("a workflow named like a built-in is skipped with a note and never shadows it", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-sw-home-", { "workflows/model.workflow.json": workflowJson("user-model") });
    const root = dir("omega-sw-ws-", {
      ".omega/workflows/help.workflow.json": workflowJson("help"),
      ".omega/workflows/ok-one.workflow.json": workflowJson("ok-one")
    });
    trust(root, home);
    const reserved = (token: string) => token === "/help" || token === "/model";
    const loaded = loadSavedWorkflows(root, reserved, { env: { OMEGA_HOME: home } });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/ok-one"]);
    const shadow = loaded.notes.filter((note) => note.reason === "shadows_builtin");
    expect(shadow.map((note) => path.basename(note.path)).sort()).toEqual(["help.workflow.json", "model.workflow.json"]);
    expect(shadow[0]!.message).toMatch(/built-in/);
  });

  it("an invalid workflow file is skipped with a note naming the file", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-sw-home-");
    const root = dir("omega-sw-ws-", {
      ".omega/workflows/broken.workflow.json": "{ not json",
      ".omega/workflows/shapeless.workflow.json": JSON.stringify({ id: "x", nodes: "nope" }),
      ".omega/workflows/Bad_Name.workflow.json": workflowJson("bad-name"),
      ".omega/workflows/huge.workflow.json": " ".repeat(600 * 1024) + workflowJson("huge"),
      ".omega/workflows/good.workflow.json": workflowJson("good")
    });
    trust(root, home);
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home } });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/good"]);
    const reasons = Object.fromEntries(loaded.notes.map((note) => [path.basename(note.path), note.reason]));
    expect(reasons).toMatchObject({
      "broken.workflow.json": "invalid_json",
      "shapeless.workflow.json": "invalid_workflow",
      "Bad_Name.workflow.json": "invalid_name",
      "huge.workflow.json": "too_large"
    });
    for (const note of loaded.notes) expect(note.message).toContain(path.basename(note.path));
  });

  it("an undecided directory admits no workspace workflow, notes the reduced directory and keeps user-scope ones", async () => {
    const { loadSavedWorkflows } = await load();
    const home = dir("omega-sw-home-", { "workflows/standup.workflow.json": workflowJson("standup") });
    const root = dir("omega-sw-ws-", { ".omega/workflows/release-notes.workflow.json": workflowJson("release-notes") });
    const loaded = loadSavedWorkflows(root, none, { env: { OMEGA_HOME: home } });
    expect(loaded.accepted.map((entry) => entry.command)).toEqual(["/standup"]);
    expect(loaded.notes).toContainEqual(expect.objectContaining({ reason: "directory_reduced" }));
  });

  it("savedWorkflowInput maps JSON args to JSON input and plain args to text", async () => {
    const { savedWorkflowInput } = await load();
    expect(savedWorkflowInput('{"version":"1.2.0"}')).toEqual({ version: "1.2.0" });
    expect(savedWorkflowInput("[1, 2]")).toEqual([1, 2]);
    expect(savedWorkflowInput("v1.2 with fixes")).toBe("v1.2 with fixes");
    expect(savedWorkflowInput("{broken")).toBe("{broken");
    expect(savedWorkflowInput("   ")).toBe("");
  });
});
