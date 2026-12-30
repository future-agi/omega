import { mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { omegaHomeResiduals } from "./omega-home-residuals.js";

const roots: string[] = [];
const make = async (): Promise<string> => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) =>
    mkdtemp(path.join(os.tmpdir(), "omega-residual-")),
  );
  roots.push(root);
  return root;
};
afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("omegaHomeResiduals", () => {
  it("reports handoff and gateway stores that retain a selected fact", async () => {
    const root = await make();
    const workspace = path.join(root, "project"),
      omega = path.join(workspace, ".omega"),
      home = path.join(root, "home");
    await mkdir(path.join(omega, "handoff-attachments", "abc"), { recursive: true });
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(omega, "handoff-attachments", "abc", "1-note.txt"),
      "the staging server is heron-four",
    );
    await writeFile(
      path.join(home, "gateway-replies.json"),
      JSON.stringify({ rows: [{ text: "heron-four" }] }),
    );
    expect(
      omegaHomeResiduals({
        workspaceRoot: workspace,
        env: { OMEGA_HOME: home },
        facts: ["heron-four"],
      }),
    ).toEqual([".omega/handoff-attachments", "OMEGA_HOME/gateway-replies.json"]);
  });

  it("fails closed on symlinked attachments", async () => {
    const root = await make();
    const workspace = path.join(root, "project"),
      omega = path.join(workspace, ".omega"),
      outside = path.join(root, "outside.txt");
    await mkdir(path.join(omega, "handoff-attachments"), { recursive: true });
    await writeFile(outside, "heron-four");
    await symlink(outside, path.join(omega, "handoff-attachments", "linked"));
    expect(
      omegaHomeResiduals({
        workspaceRoot: workspace,
        env: { OMEGA_HOME: path.join(root, "home") },
        facts: ["heron-four"],
      }),
    ).toEqual([".omega/handoff-attachments"]);
  });
});
