// B2P12-2: a managed restart refused because the live revision is not proven this machine's own (LiveRevisionUnproven) is a
// refusal, not a failure: the CLI prints the deployer's fixed text alone and exits 2, as scale, env and a plain deploy do.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveRevisionUnproven } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const fake = vi.hoisted(() => ({ error: undefined as unknown }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, restartLocalDocker: async () => { throw fake.error; } };
});

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-restart-proof-cli-"))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("omega deploy restart --local-docker of an unproven live revision", () => {
  it("exits 2 with the refusal's fixed text", async () => {
    const message = "A restart of sample is refused: revision 1's record is not proven written on this machine, so neither its image nor its recorded settings are used.";
    fake.error = new LiveRevisionUnproven(message, 1);
    const err: string[] = [];
    const io = { print: () => {}, printError: (text: string) => { err.push(text); }, env: {} };
    expect(await deployCommand(["restart", "--local-docker", "--project", root, "--name", "sample", "--yes"], io)).toBe(2);
    expect(err.join("\n")).toBe(message);
  });
});
