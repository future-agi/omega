import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import type { CreateOmegaAgentOptions } from "./types.js";

/**
 * True status: the Omega Agents capability rows for the tool forge, Studio and cloud
 * connectors state their status in neutral words ("not in this release"), never a plan ("planned for later phases"),
 * and the behaviour matches: no option adds them, so the model is offered no forge or connector tool.
 */
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const PLANNING = /later phases|planned|\byet\b|coming soon|roadmap|follow-up/iu;

async function handleWith(extra: Record<string, unknown>) {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-agents-true-status-"));
  dirs.push(workspaceRoot);
  const offered: string[] = [];
  const provider = functionModel({ respond: (request) => { offered.push(...(request.tools ?? []).map((tool) => tool.name)); return "done"; } });
  const handle = await createOmegaAgent({ provider, workspaceRoot, ...extra } as CreateOmegaAgentOptions);
  return { handle, offered };
}

describe("true status: Omega Agents states what it does not have, and has none of it", () => {
  it("the forge, Studio and cloud connectors row is unavailable, in neutral words, on a default and an opted-in handle", async () => {
    const skillsDir = await mkdtemp(path.join(tmpdir(), "omega-agents-true-status-skills-"));
    dirs.push(skillsDir);
    for (const extra of [{}, { skills: { directories: [skillsDir] } }]) {
      const { handle } = await handleWith(extra);
      const row = handle.capabilities.find((item) => /forge, Studio and cloud connectors/.test(item.name));
      expect(row?.status).toBe("unavailable");
      expect(row?.detail).toContain("Tool forge and cloud connectors are not options on this handle. Studio integration is separate from this capability row: an omegaAgentEntry factory supplies the handle, and the adapter maps its event stream into observations.");
      for (const item of handle.capabilities.filter((entry) => entry.status === "unavailable")) {
        expect(item.detail, item.name).not.toMatch(PLANNING);
      }
      await handle.close();
    }
  });

  it("no option adds a forge, connector or Studio tool: the model is offered none, even when the caller asks", async () => {
    const { handle, offered } = await handleWith({ forge: true, connectors: ["integration.crm"], studio: true });
    const result = await handle.run("list the workspace");
    expect(result.status).toBe("completed");
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((name) => /forge|connector|integration|studio/iu.test(name))).toEqual([]);
    expect(handle.capabilities.find((item) => /forge, Studio and cloud connectors/.test(item.name))?.status).toBe("unavailable");
    await handle.close();
  });
});
