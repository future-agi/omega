import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatM1ReleasePackageProofArtifactRelativePath,
  chatM1ReleaseRunArtifactRelativePath,
  inspectChatM1ReleasePackageProofArtifact,
  inspectChatM1ReleaseRunArtifact,
} from "./chat/m1-release-acceptance.js";
import { buildChatSetupAnswerFilePlan } from "./chat/setup-wizard.js";
import { deriveDefaultAcceptanceChecks } from "./chat/verify-tree.js";
import { setupCreatedWorktree } from "./chat/worktree-setup.js";
import { collectGatewayAccessDoctorCheck } from "./doctor/access-control.js";
import { hooksCommand } from "./hooks-command.js";
import { parseJsonOfFile } from "./json-file.js";
import { learnLoopCommand } from "./learn-loop-command.js";
import { readLearnLoopOutputsFile } from "./learn-loop-evaluation.js";
import { mcpCommand } from "./mcp-command.js";
import { rollbackMigration } from "./migrate/apply.js";
import { exportProjectArchive } from "./project-archive.js";
import { setupCommand } from "./setup-command.js";

/** No shape that a masker knows, so only an error that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");
/** JSON.parse quotes the text around the fault in this one, and names no place. */
const BROKEN = `{\n  "note": ${VALUE}\n}`;
const PLACE = "invalid JSON syntax at position 12 (line 2 column 11)";

function quotesNothing(text: string): void {
  for (let at = 0; at + 4 <= VALUE.length; at += 1)
    expect(text).not.toContain(VALUE.slice(at, at + 4));
}

describe("a file that is not valid JSON", () => {
  let root = "";
  const file = (name: string, text = BROKEN): string => {
    const at = path.join(root, name);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, text);
    return at;
  };
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "omega-broken-json-"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const sink = () => {
    const parts: string[] = [];
    return { write: (text: string) => parts.push(text) > 0, text: () => parts.join("") };
  };
  const hooks = async (...args: string[]): Promise<string> => {
    const out = sink();
    const io = { workspace: root, stdout: out, stderr: out, isTty: true };
    const code = await hooksCommand(args, io).catch((error: Error) => {
      out.write(error.message);
      return 1;
    });
    expect(code).toBe(1);
    return out.text();
  };
  const learnLoop = async (...args: string[]): Promise<string> => {
    const out = sink();
    expect(await learnLoopCommand(args, { stdout: out, stderr: out })).toBe(1);
    return out.text();
  };

  const shown: ReadonlyArray<readonly [string, () => Promise<string> | string, string]> = [
    [
      "omega hooks import",
      () => hooks("import", file("settings.json"), "--yes"),
      `settings.json: ${PLACE}`,
    ],
    [
      "omega hooks import, into a broken hooks file",
      () => {
        const command = { type: "command", command: "true" };
        file(".omega/hooks.json");
        return hooks(
          "import",
          file("settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [command] }] } })),
          "--yes",
        );
      },
      `hooks.json is not valid JSON: ${PLACE}`,
    ],
    [
      "omega hooks add",
      () => {
        file(".omega/hooks.json");
        return hooks("add", "Stop", "--command", "true", "--yes");
      },
      `hooks.json is not valid JSON: ${PLACE}`,
    ],
    [
      "the setup of a new worktree",
      async () => {
        file(".omega/worktree.json");
        const at = {
          sourceRoot: root,
          worktreeRoot: root,
          branch: "b",
          created: true,
          trusted: true,
        };
        return JSON.stringify(await setupCreatedWorktree(at as never));
      },
      `worktree.json could not be read: ${PLACE}`,
    ],
    [
      "the check of package.json",
      () => {
        file("package.json");
        return JSON.stringify(deriveDefaultAcceptanceChecks(root).map((check) => check.run?.()));
      },
      PLACE,
    ],
    [
      "omega learn loop retention",
      () => learnLoop("retention", "--receipts", file("receipts.json")),
      `receipts.json" is not valid JSON: ${PLACE}`,
    ],
    [
      "omega learn loop imitate, the trace",
      () =>
        learnLoop("imitate", "--peer-trace", file("trace.json"), "--task", file("task.json", "{}")),
      `trace.json" is not valid JSON: ${PLACE}`,
    ],
    [
      "omega learn loop imitate, the task",
      () =>
        learnLoop(
          "imitate",
          "--peer-trace",
          file("trace.json", JSON.stringify({ peerId: "p", steps: [], outcome: "success" })),
          "--task",
          file("task.json"),
        ),
      `task.json" is not valid JSON: ${PLACE}`,
    ],
    [
      "omega learn loop --outputs",
      () =>
        readLearnLoopOutputsFile(file("outputs.json")).then(
          () => "",
          (error: Error) => error.message,
        ),
      `outputs.json: ${PLACE}`,
    ],
    [
      "omega setup --answers",
      async () => {
        const out = sink();
        const args = ["--answers", file("answers.json"), "--dry-run", "--json"];
        await setupCommand(args, {
          stdout: out,
          stderr: out,
          workspaceRoot: root,
          env: { OMEGA_HOME: path.join(root, "home") },
        } as never);
        return out.text();
      },
      `could not read setup answers: ${PLACE}`,
    ],
    [
      "/setup with an answers file",
      () => {
        file("answers.json");
        return JSON.stringify(
          buildChatSetupAnswerFilePlan({
            answers: "answers.json",
            workspaceRoot: root,
            projectId: "p",
          } as never),
        );
      },
      `could_not_read_setup_answers: ${PLACE}`,
    ],
    [
      "omega project export",
      () => {
        file(".omega/chat.config.json");
        return exportProjectArchive("out.json", root).then(
          () => "",
          (error: Error) => error.message,
        );
      },
      `chat.config.json is not valid JSON: ${PLACE}`,
    ],
    [
      "omega migrate --rollback",
      () => {
        file(".omega/backups/b1/manifest.json");
        return JSON.stringify(rollbackMigration(root, "b1"));
      },
      PLACE,
    ],
    [
      "the release check of a saved run",
      async () => {
        file(chatM1ReleaseRunArtifactRelativePath("p", "s"));
        file(chatM1ReleasePackageProofArtifactRelativePath("p", "s"));
        const of = { workspaceRoot: root, projectId: "p", sessionId: "s" };
        const run = JSON.stringify(await inspectChatM1ReleaseRunArtifact(of));
        expect(run).toContain(PLACE);
        return run + JSON.stringify(await inspectChatM1ReleasePackageProofArtifact(of));
      },
      `Invalid JSON: ${PLACE}`,
    ],
  ];
  it.each(shown)("%s names the place and quotes nothing", async (_name, run, expected) => {
    const text = await run();
    expect(text).toContain(expected);
    quotesNothing(text);
  });

  it("omega doctor says that a file of the gateway is broken, not what is in it", () => {
    file("home/gateway.json");
    const text = JSON.stringify(
      collectGatewayAccessDoctorCheck({ OMEGA_HOME: path.join(root, "home") }),
    );
    expect(text).toContain("corrupt gateway store: gateway.json");
    quotesNothing(text);
  });

  it("omega mcp add-json names the place in the text it was given", async () => {
    const parts: string[] = [];
    const io = { cwd: root, stdout: (text: string) => void parts.push(text) };
    expect(await mcpCommand(["add-json", "x", `{"env": ${VALUE}}`], io as never)).toBe(2);
    expect(parts.join("")).toContain("Invalid JSON: invalid JSON syntax at position 8");
    quotesNothing(parts.join(""));
  });

  it("names the file for a caller that shows the error as it is", () => {
    expect(() => parseJsonOfFile(BROKEN, "spec.json")).toThrow(
      `spec.json is not valid JSON: ${PLACE}`,
    );
    expect(parseJsonOfFile('{"a": 1}', "spec.json")).toEqual({ a: 1 });
  });
});
