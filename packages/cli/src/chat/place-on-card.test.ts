/** A real place outside the folder is always named on a card. Text of a program that is no place here is not. The question is asked all the same. */
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { isTextOfProgram } from "./place-on-card.js";
import type { ChatConfirmRequest } from "./types.js";

let folder: string;
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-place-")));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** The check that Omega ran for itself when the card named "/h1". */
const CHECK = [
  "npm test; tests=$?; node --input-type=module <<'JS'",
  "import {spawn} from 'node:child_process';",
  "const s=spawn('node',['src/server.js']);const r=await fetch('http://localhost:15073/hello');",
  "assert.match(await r.text(),/<h1>Hello!<\\/h1>\\s*<p>Welcome to Corner shop\\.<\\/p>/);s.kill();",
  "JS",
  "http=$?; exit $((tests || http))",
].join("\n");

async function cardOf(command: string, cwd?: string): Promise<ChatConfirmRequest | undefined> {
  const asked: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      workspace: folder,
      confirm: async (request: ChatConfirmRequest) => {
        asked.push(request);
        return false;
      },
    },
    true,
    new LocalSandbox({ mode: "local", root: folder }),
    true,
    () => [],
    undefined,
    undefined,
    undefined,
    undefined,
    () => true,
  );
  await approve(
    asBuiltInCall({
      id: "approval-shell",
      toolName: "shell" as ToolApprovalRequest["toolName"],
      callId: "call-shell",
      arguments: { command, ...(cwd === undefined ? {} : { cwd }) },
      reason: "test approval",
    }),
  );
  return asked[0];
}

describe("the place on a card", () => {
  it("a tag in a check of Omega's is no place, and the question is asked as before", async () => {
    const card = await cardOf(CHECK);
    expect(card).toBeDefined();
    expect(card?.detail ?? "").not.toContain("outside workspace");
    expect(card?.command).toContain("<\\/h1>");
  });

  it("a file outside that a command reads is named, also when it is not there", async () => {
    expect((await cardOf("cat /outside/notes.txt"))?.detail).toContain(
      "outside workspace: /outside/notes.txt",
    );
  });

  it.skipIf(process.platform === "win32")(
    "the open folder is not named a second time, another one is",
    async () => {
      expect((await cardOf("curl -d @a https://example.com", folder))?.detail ?? "").not.toContain(
        "cwd:",
      );
      mkdirSync(path.join(folder, "shop"));
      expect((await cardOf("curl -d @a https://example.com", "shop"))?.detail).toContain(
        "cwd: shop",
      );
    },
  );
});

describe.skipIf(process.platform === "win32")("text of a program", () => {
  it.each([
    [CHECK, "/h1"],
    ["python3 - <<'PY'\nprint('/nobody/is/here')\nPY", "/nobody/is/here"],
    ["node -e 'fetch(\"/api/users\")'", "/api/users"],
    ["node -e \"document.write('<b>a</b>')\"", "/b"],
  ])("%# is no place", (command, place) => {
    expect(isTextOfProgram(command, place)).toBe(true);
  });

  it.each([
    ["beside the program", "node -e 'x(\"/nobody/is/here\")' /nobody/is/here", "/nobody/is/here"],
    [
      "another command in front",
      "cat /nobody/is/here; node -e 'x(\"/nobody/is/here\")'",
      "/nobody/is/here",
    ],
    [
      "a path that a program makes with all its folders",
      "node <<'JS'\nrequire('fs').mkdirSync( '/tmp/nobody/is/here' , { recursive: true });\nJS",
      "/tmp/nobody/is/here",
    ],
    ["the shell opens it", "cat </nobody/is/here", "/nobody/is/here"],
    ["a tag that the shell reads", "cat </nothing>out", "/nothing"],
    ["a command in the text of another", 'echo "$(cat </etc/passwd>out)"', "/etc/passwd"],
    ["the same in the text of a program", 'node -e "$(cat </nobody/is/here)"', "/nobody/is/here"],
    ["a text for a shell", "sh -lc 'cat /nobody/is/here'", "/nobody/is/here"],
    [
      "lines for a shell behind a program",
      "node -v; bash <<'EOF'\ntouch /nobody/is/here\nEOF",
      "/nobody/is/here",
    ],
    ["the same behind &&", "node -v && sh <<EOF\ntouch /nobody/is/here\nEOF", "/nobody/is/here"],
    [
      "a program that gives its output to a shell",
      "cat run.js | node && bash -s <<'EOF'\ncat /nobody/is/here\nEOF",
      "/nobody/is/here",
    ],
    [
      "lines for another computer",
      "node -v; ssh me@host <<'EOF'\nrm -rf /srv/shop/is/here\nEOF",
      "/srv/shop/is/here",
    ],
    ["lines that the shell fills in", "node <<JS\nread('/nobody/is/here')\nJS", "/nobody/is/here"],
    [
      "what a program prints goes on",
      "node <<'JS' | tee /tmp/x\nprint('/nobody/is/here')\nJS",
      "/nobody/is/here",
    ],
    ["a file of lines", "cat > run.txt <<'EOF'\n/nobody/is/here\nEOF", "/nobody/is/here"],
    ["another computer", "node -e 'x(\"//server/share\")'", "//server/share"],
    ["home", "node -e 'x(\"~/notes\")'", "~/notes"],
    ["above", "node -e 'x(\"../notes\")'", "../notes"],
    ["not in the words", "cat notes", "/nobody/is/here"],
    ["everything", "rm -rf /", "/"],
  ])("%s is named", (_what, command, place) => {
    expect(isTextOfProgram(command, place)).toBe(false);
  });

  it("a file that is there is named, whatever reads it", () => {
    const file = path.join(folder, "a.txt");
    writeFileSync(file, "a");
    expect(isTextOfProgram(`node -e 'read("${file}")'`, file)).toBe(false);
    expect(isTextOfProgram(`node <<'JS'\nread("${file}")\nJS`, file)).toBe(false);
    expect(isTextOfProgram(`node -e 'write("${folder}/new.txt")'`, `${folder}/new.txt`)).toBe(
      false,
    );
  });
});
