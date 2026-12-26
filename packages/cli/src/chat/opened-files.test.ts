import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool, quickShellEscalation } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { handleQuickShell } from "./input-workflow.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { filesPerhapsWritten, outsideFilesToOpen } from "./refused-anyway.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

let base: string, shop: string, sandbox: ReadRootSandbox;
beforeEach(() => {
  // Not in a folder for temporary files: a held command has its own.
  base = realpathSync(
    mkdtempSync(path.join(import.meta.dirname, "..", "..", "node_modules", "omega-opened-")),
  );
  // It is this person's home: files in the home of somebody else are closed.
  vi.stubEnv("HOME", base);
  shop = path.join(base, "shop");
  for (const folder of ["shop", "other/.git", ".hidden"])
    mkdirSync(path.join(base, folder), { recursive: true });
  writeFileSync(path.join(shop, "a.txt"), "copy me");
  writeFileSync(path.join(base, "there.txt"), "was here\n");
  sandbox = new ReadRootSandbox({ primaryRoot: shop });
});
afterEach(async () => {
  await sandbox.dispose();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});
const isHeld = (): boolean => sandbox.describeConfinement().shell.writeConfinement === "enforced";

/** What the gate says to a line, the card if there is one, and then the run as the shell tool starts it. */
async function call(
  line: string,
  yes = true,
  onCard = () => {},
  mode: "default" | "full-access" = "default",
  then = line,
) {
  const cards: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: new SessionToolApprovals(),
      confirm: (card: ChatConfirmRequest) => {
        cards.push(card);
        onCard();
        return Promise.resolve(yes);
      },
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => mode,
    () => [],
    () => true,
  );
  const request = {
    id: "r",
    callId: "c",
    toolName: "shell",
    arguments: { command: line },
    reason: "asks",
  };
  const decision = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  const result = decision.approved ? await run(then) : undefined;
  const { approved, reason, metadata } = decision;
  return { approved, reason, metadata, cards, result };
}
const run = (line: string) =>
  sandbox.run({ command: "bash", args: ["-lc", line], timeoutMs: 120_000 });
const text = (name: string): string => readFileSync(path.join(base, name), "utf8");

// Each test runs real commands in the sandbox; a busy machine needs more than five seconds for some of them.
vi.setConfig({ testTimeout: 30_000 });

describe.skipIf(process.platform === "win32")(
  "a yes to a command that writes outside the open folder",
  () => {
    it.each([
      ["echo hello > ../new.txt", "new.txt", "hello\n"],
      ["echo more >> ../there.txt", "there.txt", "was here\nmore\n"],
      ["cp a.txt ../new.txt", "new.txt", "copy me"],
      ["cp a.txt ../other", "other/a.txt", "copy me"],
      ["echo t | tee ../new.txt", "new.txt", "t\n"],
      ["touch ../new.txt", "new.txt", ""],
      ["ls nowhere > ../new.txt 2>/dev/null || echo no; echo end", "new.txt", ""],
      ["node -e 'console.log(1 + 1)' > ../new.txt && cat ../new.txt", "new.txt", "2\n"],
    ])("names the file on the card, and the command writes it: %s", async (line, name, content) => {
      if (!isHeld()) return;
      const { approved, cards, result } = await call(line);
      expect(approved).toBe(true);
      expect(cards).toHaveLength(1);
      expect(cards[0]?.detail).toBe(`writes outside workspace: ${path.join(base, name)}`);
      expect(result?.exitCode).toBe(0);
      expect(text(name)).toBe(content);
    });

    it("opens every file that stands on the card, and nothing beside them", async () => {
      if (!isHeld()) return;
      const { cards, result } = await call(
        `echo 1 > ../one.txt; echo 2 > ../two.txt; node -e 'const name = "three"; try { fs.writeFileSync("../" + name + ".txt", "3") } catch (error) { console.log(error.code) }'`,
      );
      expect(cards[0]?.detail).toBe(
        ["one.txt", "two.txt"]
          .map((name) => `writes outside workspace: ${path.join(base, name)}`)
          .join("\n"),
      );
      expect(result?.stdout).toMatch(/^E(?:ACCES|PERM)\n$/u);
      const files = readdirSync(base).filter((name) => name.endsWith(".txt"));
      expect(files.sort()).toEqual(["one.txt", "there.txt", "two.txt"]);
    });

    it("gives a copied program the rights of the first one", async () => {
      if (!isHeld()) return;
      writeFileSync(path.join(shop, "tool.sh"), "#!/bin/sh\necho runs\n", { mode: 0o755 });
      expect((await call("cp tool.sh ../tool.sh")).result?.exitCode).toBe(0);
      expect(statSync(path.join(base, "tool.sh")).mode & 0o111).toBe(0o111);
      expect((await call("cp a.txt ../plain.txt")).result?.exitCode).toBe(0);
      expect(statSync(path.join(base, "plain.txt")).mode & 0o111).toBe(0);
    });

    it("holds for one run of this line, and for no other line", async () => {
      if (!isHeld()) return;
      const line = "echo hello > ../new.txt";
      await call(line);
      rmSync(path.join(base, "new.txt"));
      expect((await run(line)).exitCode).not.toBe(0);
      const other = await call(line, true, undefined, undefined, "echo other > ../new.txt");
      expect(other.result?.exitCode).not.toBe(0);
      expect(existsSync(path.join(base, "new.txt"))).toBe(false);
    });

    it("opens nothing after a no", async () => {
      const { approved, cards } = await call("echo hello > ../new.txt", false);
      expect([approved, cards.length]).toEqual([false, 1]);
      if (isHeld()) expect((await run("echo hello > ../new.txt")).exitCode).not.toBe(0);
    });

    it("leaves no empty file behind that the command has not touched", async () => {
      if (!isHeld()) return;
      const { approved, result } = await call("false && echo no > ../new.txt; true");
      expect([approved, result?.exitCode]).toEqual([true, 0]);
      expect(existsSync(path.join(base, "new.txt"))).toBe(false);
      const file = path.join(base, "new.txt");
      expect(result?.stderr).toBe(
        `omega: the command did not write "${file}". Omega had made it empty, so that the command may write it, and has taken it away again.\n`,
      );
      // The command sees the empty file: then it must not look as if it had been written.
      const looked = await call("test -e ../new.txt || echo first > ../new.txt");
      expect(existsSync(file)).toBe(false);
      expect(looked.result?.stderr).toContain("the command did not write");
    });

    it("does not open a file that has become a link since the card", async () => {
      if (!isHeld()) return;
      const line = "echo hello > ../new.txt";
      await call(line, true, () =>
        symlinkSync(path.join(base, "there.txt"), path.join(base, "new.txt")),
      );
      expect(text("there.txt")).toBe("was here\n");
    });

    it.each([
      ["a folder that it makes", "mkdir ../new"],
      ["a file that it moves there", "mv a.txt ../new.txt"],
      ["a folder that it deletes", "rmdir ../other"],
      ["a file in whose place it puts a new one", "sed -i s/was/is/ ../there.txt"],
      ["one of two files", "echo 1 > ../new.txt; mkdir ../new"],
      ["a file whose folder is not there", "echo x > ../nowhere/new.txt"],
      ["a file in a hidden folder", "echo x > ../.hidden/new.txt"],
      ["a hidden file", "echo x >> ../.bashrc"],
      ["the settings of another project", "echo x >> ../other/.git/config"],
      ["a file of the system", "echo x > /etc/omega-new.txt"],
      ["a folder", "echo x > ../other"],
      ["a name with a quotation mark", `echo x > '../a"b.txt'`],
      ["a name with a backslash", String.raw`echo x > '../a\b.txt'`],
    ])("is not asked for where it could not keep it: %s", async (_, line) => {
      if (!isHeld()) return;
      const { approved, cards } = await call(line);
      expect([approved, cards.length]).toEqual([false, 0]);
      expect(outsideFilesToOpen(line, undefined, sandbox)).toBeUndefined();
    });

    it.each([
      [`node -e 'fs.writeFileSync("BASE/new.txt", "x")'`, "new.txt", "x"],
      [`node -e "require('fs').appendFileSync('../there.txt', 'x')"`, "there.txt", "was here\nx"],
      [`node -e "fs.copyFileSync('a.txt', \\"BASE/new.txt\\")"`, "new.txt", "copy me"],
      [`python3 -c 'open("BASE/new.txt", "w").write("x")'`, "new.txt", "x"],
      [
        `python3 -c 'from pathlib import Path; Path("BASE/new.txt").write_text("x")'`,
        "new.txt",
        "x",
      ],
      ["sort -o BASE/new.txt a.txt", "new.txt", "copy me\n"],
    ])(
      "opens the file that code or an option names as written: %s",
      async (given, name, content) => {
        if (!isHeld()) return;
        const { cards, result } = await call(given.replaceAll("BASE", base));
        expect(cards[0]?.detail).toBe(`writes outside workspace: ${path.join(base, name)}`);
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(text(name)).toBe(content);
      },
    );

    it.each([
      ["ls nowhere 2>/dev/null || echo no > ../new.txt", "no\n"],
      ["ls nowhere 2>/dev/null ||\n  echo no > ../new.txt", "no\n"],
      ["cat a.txt | sort | tee ../new.txt > /dev/null", "copy me"],
      ["cat a.txt | sort > ../new.txt; ls", "copy me"],
      ["if [ -f a.txt ]; then cp a.txt ../new.txt; else ls; fi", "copy me"],
      ["for one in 1 2; do echo $one >> ../new.txt; done", "1\n2\n"],
      ["(ls > /dev/null; echo in > ../new.txt)", "in\n"],
      ["cat <<END > ../new.txt\n> ../quoted.txt\nEND", "> ../quoted.txt\n"],
      ["cd .. && echo there > new.txt", "there\n"],
      ["node - <<'END'\nrequire('fs').writeFileSync('../new.txt', 'x')\nEND", "x"],
      ["node <<END\nrequire('fs').writeFileSync('../new.txt', 'x')\nEND", "x"],
      ["echo ä🙂 > in.txt && { cp in.txt ../new.txt; }", "ä🙂\n"],
    ])(
      "opens the file also where nobody knows whether the line comes to it: %s",
      async (line, content) => {
        if (!isHeld()) return;
        const { cards, result } = await call(line);
        expect(cards[0]?.detail).toContain(
          `writes outside workspace: ${path.join(base, "new.txt")}`,
        );
        expect(cards[0]?.detail).not.toContain("quoted.txt");
        expect(cards).toHaveLength(1);
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(text("new.txt").trimEnd()).toBe(content.trimEnd());
      },
    );

    it.each([
      [String.raw`echo x > ../a\ b.txt`, "a b.txt"],
      [`echo x > ../a' b'.txt`, "a b.txt"],
      [`echo x 2> ../"a b".txt`, "a b.txt"],
      [`sort -o ../th'er'e.txt a.txt`, "there.txt"],
      [String.raw`sort --output=../a\$b.txt a.txt`, "a$b.txt"],
    ])("reads the name as the shell does: %s", async (line, name) => {
      if (!isHeld()) return;
      const { cards, result } = await call(line);
      expect(cards[0]?.detail).toBe(`writes outside workspace: ${path.join(base, name)}`);
      expect(result?.exitCode).toBe(0);
      expect(existsSync(path.join(base, name))).toBe(true);
    });

    it("says on the card which place it could not read, and does not open it", async () => {
      if (!isHeld()) return;
      const { cards, result } = await call("N=n; echo x > ../new.txt; echo y > ../$N.txt");
      expect(cards[0]?.detail).toContain(
        `writes outside workspace: ${path.join(base, "new.txt")}\nstays closed, only the shell can read it: ../$N.txt`,
      );
      expect(result?.exitCode).not.toBe(0);
      expect(existsSync(path.join(base, "n.txt"))).toBe(false);
    });

    it.each([
      `grep -rn 'writeFileSync("BASE/new.txt")' .`,
      `echo 'now > BASE/new.txt'`,
      "grep -o BASE/there.txt a.txt",
      `cd ../shop && node -e 'console.log("a > ../b.txt")'`,
      "echo x > in.txt || echo y > ./out.txt",
      "ls 2>&1 | tee in.txt",
      "cat <<END\nx > BASE/new.txt\nEND",
      `echo x > BASE/a"b`,
      `echo x > BASE/a"b\nc".txt`,
      `node -e 'fs.writeFileSync("BASE/new" + ".txt", "x")'`,
      "sed s/a/b/ BASE/there.txt",
    ])("names no file as written where the line writes none outside: %s", async (line) => {
      expect(filesPerhapsWritten(line.replaceAll("BASE", base), undefined, sandbox)).toEqual([]);
    });

    it("asks about a folder for temporary files only when the same line comes again", async () => {
      if (!isHeld()) return;
      vi.spyOn(sandbox, "environmentOf").mockReturnValue({ XDG_RUNTIME_DIR: base });
      const file = path.join(realpathSync("/tmp"), `omega-opened-${process.pid}.txt`);
      const line = `echo hello > ${file}`;
      try {
        const first = await call(line);
        expect([first.approved, first.cards.length]).toEqual([false, 0]);
        expect(first.metadata?.["reasonForModel"]).toMatch(
          /^Not run: write to "\$TMPDIR" .+ send the same line again: then they are asked\.$/u,
        );
        expect(first.reason).toMatch(
          /^"\/.+ lies outside the folder that is open here .+ so Omega did not ask\./u,
        );
        const perhaps = await call(`ls || echo hello > ${file}`);
        expect([perhaps.approved, perhaps.cards.length]).toEqual([false, 0]);
        expect((await call(`echo other > ${file}`)).cards).toHaveLength(0);
        const again = await call(line);
        expect(again.cards[0]?.detail).toBe(`writes outside workspace: ${file}`);
        expect(again.result?.exitCode).toBe(0);
        expect(readFileSync(file, "utf8")).toBe("hello\n");
      } finally {
        rmSync(file, { force: true });
      }
    });

    it("asks at once about it where commands have no such folder of their own", async () => {
      if (!isHeld() || process.platform !== "linux") return;
      vi.spyOn(sandbox, "environmentOf").mockReturnValue({});
      vi.spyOn(process as { geteuid: () => number }, "geteuid").mockReturnValue(4_242_424);
      const file = path.join(realpathSync("/tmp"), `omega-at-once-${process.pid}.txt`);
      try {
        expect((await call(`echo hello > ${file}`)).cards).toHaveLength(1);
        expect(readFileSync(file, "utf8")).toBe("hello\n");
      } finally {
        rmSync(file, { force: true });
      }
    });

    it("opens nothing that the line does not name as written", async () => {
      if (!isHeld()) return;
      writeFileSync(
        path.join(shop, "quiet.js"),
        `require("node:fs")["write" + "FileSync"](process.argv[2], "x")`,
      );
      const { cards, result } = await call(`node quiet.js ${base}/there.txt`);
      expect(cards).toHaveLength(1);
      expect(result?.exitCode).not.toBe(0);
      expect(text("there.txt")).toBe("was here\n");
    });

    it("opens the files of a line that the person typed, and no closed place", async () => {
      if (!isHeld()) return;
      const env = { OMEGA_HOME: path.join(base, "omega-home") };
      const trust = (decision: "trusted" | "reduced"): void => {
        recordDirectoryTrustDecision({ workspaceRoot: shop, decision, sessionId: "s", env });
      };
      trust("trusted");
      const type = async (
        command: string,
        yes = true,
        how: Pick<ChatCommandIo, "personTyped" | "nobodyAnswers"> = { personTyped: true },
      ): Promise<string> => {
        let shown = "";
        await handleQuickShell({
          command,
          sandbox,
          io: {
            stdout: {
              write: (part: string) => {
                shown += part;
                return true;
              },
            },
            env,
            ...how,
          },
          json: false,
          escalation: quickShellEscalation,
          confirm: () => Promise.resolve(yes),
        });
        return shown;
      };
      expect(await type("echo hello > ../new.txt")).toContain("exit 0");
      expect(text("new.txt")).toBe("hello\n");
      // A line that a pipe or a script hands in is nobody's yes, and in a folder that is not trusted the line is as ever.
      for (const how of [{}, { nobodyAnswers: true }])
        expect(await type("echo other > ../new.txt", true, how)).not.toContain("exit 0");
      trust("reduced");
      expect(await type("echo other > ../new.txt")).not.toContain("exit 0");
      trust("trusted");
      expect(text("new.txt")).toBe("hello\n");
      expect(await type("echo x > ../.hidden/new.txt")).not.toContain("exit 0");
      expect(readdirSync(path.join(base, ".hidden"))).toEqual([]);
      await type("rm ../there.txt; echo x > ../other/no.txt", false);
      expect(
        (await run("rm ../there.txt; echo x > ../other/no.txt").catch(() => ({ exitCode: 1 })))
          .exitCode,
      ).not.toBe(0);
      expect(existsSync(path.join(base, "other", "no.txt"))).toBe(false);
    });

    it("opens nothing in full access: nobody has said yes to the file", async () => {
      if (!isHeld()) return;
      const { cards, result } = await call("echo x > ../new.txt", true, undefined, "full-access");
      expect(cards).toHaveLength(0);
      expect(result?.exitCode).not.toBe(0);
      expect(existsSync(path.join(base, "new.txt"))).toBe(false);
    });

    it("still names a file outside that the line only reads", async () => {
      if (!isHeld()) return;
      const { cards, result } = await call("cp ../there.txt ../new.txt");
      expect(cards[0]?.detail).toBe(
        `writes outside workspace: ${path.join(base, "new.txt")}\noutside workspace: ../there.txt`,
      );
      expect(result?.exitCode).toBe(0);
      expect(text("new.txt")).toBe("was here\n");
    });

    it("opens no file that has a second name, also not one that got it since the card", async () => {
      if (!isHeld()) return;
      const line = "echo x >> ../there.txt";
      const second = (): void =>
        linkSync(path.join(base, "there.txt"), path.join(base, "second.txt"));
      expect((await call(line, true, second)).result?.exitCode).not.toBe(0);
      expect((await call(line)).cards).toHaveLength(0);
      expect(text("there.txt")).toBe("was here\n");
    });

    it("does not change who may read a file that is there", async () => {
      if (!isHeld()) return;
      const before = statSync(path.join(base, "there.txt")).mode;
      await call("echo more >> ../there.txt");
      expect(statSync(path.join(base, "there.txt")).mode).toBe(before);
    });
  },
);
