// Test plumbing for quickstart.ts, shared by its test and its output script: a workspace holding
// notes.md, and the three OpenAI responses the run receives (read, write, answer), replayed with no key.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { replyExchange, type ReplayFixture } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";

export const NOTES = "Release 2.4 ships on Friday. Two blockers remain: the billing export and the SSO timeout.\n";
export const SUMMARY = "Release 2.4 ships Friday; the billing export and the SSO timeout still block it.\n";

/** The three responses of a run that reads notes.md, asks to write `file`, then answers `answer`. */
export function quickstartReplay(file: string, answer: string): ReplayFixture {
  return {
    description: `Omega Agents quickstart: file_read, then a file_write of ${file}, then the answer`,
    exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_read", name: "file_read", arguments: { path: "notes.md" } }], id: "01" }),
      replyExchange(
        MODELS.openai,
        { toolCalls: [{ id: "call_write", name: "file_write", arguments: { path: file, content: SUMMARY } }], id: "02" },
        { toolResultIncludes: ["Two blockers remain"] }
      ),
      replyExchange(MODELS.openai, { text: answer, id: "03" })
    ]
  };
}

export const QUICKSTART_REPLAY = quickstartReplay("summary.md", "Wrote summary.md.");

/** Run `body` in a new workspace holding notes.md, with a stand-in key for the replay, then remove it. */
export async function inWorkspace<T>(body: (workspaceRoot: string) => Promise<T>): Promise<T> {
  const workspaceRoot = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-quickstart-")));
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-replay-not-a-key";
  try {
    await writeFile(path.join(workspaceRoot, "notes.md"), NOTES);
    return await body(workspaceRoot);
  } finally {
    if (key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = key;
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}
