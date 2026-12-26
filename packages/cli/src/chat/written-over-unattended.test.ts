/** `tar`, `patch` and the like over a file that git cannot give back: a person is asked, and with nobody there the command runs and one line says so. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

// Commands are held in the folder, as on most computers.
vi.mock("./shell-confinement-posture.js", async (original) => ({
  ...(await original<object>()),
  chatShellUnconfined: () => false,
  chatShellConfined: () => true,
}));

let shop: string;
beforeEach(() => {
  shop = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "omega-nobody-"))), "shop");
  mkdirSync(path.join(shop, "src"), { recursive: true });
  writeFileSync(path.join(shop, "src/a.js"), "x");
  writeFileSync(path.join(shop, "backup.tgz"), "last night");
});
afterEach(() => rmSync(path.dirname(shop), { recursive: true, force: true }));

async function run(command: string, isThere: boolean) {
  const cards: ChatConfirmRequest[] = [];
  let said = "";
  const answers = new SessionToolApprovals();
  answers.nextMessage("make the backup");
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
      stderr: { write: (text: string | Uint8Array) => ((said += String(text)), true) },
      color: false,
      sessionToolApprovals: answers,
      ...(isThere
        ? {
            confirm: async (card: ChatConfirmRequest) => {
              cards.push(card);
              return false;
            },
          }
        : {}),
    },
    isThere,
    new LocalSandbox(chatSandboxPolicy(shop, { confineShell: "off" })),
    false,
    () => [],
    undefined,
    true,
    undefined,
    () => [],
    () => true,
  );
  const request = {
    id: "r",
    callId: "x",
    toolName: "shell",
    arguments: { command },
    reason: "asks",
  };
  const { approved } = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return { approved, cards: cards.length, said };
}

it("a backup over the one of last night runs with nobody there, and stderr names the file", async () => {
  const { approved, said } = await run("tar czf backup.tgz src", false);
  expect(approved).toBe(true);
  expect(said).toMatch(
    /^omega: tar czf backup\.tgz src: this writes over backup\.tgz.*\. It runs, because nobody is here to ask\.\n$/u,
  );
});

it("a person is asked about it, and nothing stands on stderr", async () => {
  expect(await run("tar czf backup.tgz src", true)).toEqual({
    approved: false,
    cards: 1,
    said: "",
  });
});

it.each(["cat data.tgz | tar xz", "tar xf not-there.tar", "tar --checkpoint=1 -cf new.tar src"])(
  "runs without a question where no lost file is known: %s",
  async (command) => {
    expect(await run(command, true)).toEqual({ approved: true, cards: 0, said: "" });
    expect(await run(command, false)).toEqual({ approved: true, cards: 0, said: "" });
  },
);

it("says nothing where nothing is lost", async () => {
  expect(await run("tar czf new.tgz src", false)).toEqual({ approved: true, cards: 0, said: "" });
});
