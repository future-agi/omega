/** No question about a call that is refused whatever anybody answers, and a question about everything else, as before. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { outsideFolderSentence } from "./own-folder-refusal.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import {
  commandsAreApart,
  endingOthersRefusal,
  outsideWriteRefusal,
  protectedFileRefusal,
} from "./refused-anyway.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { renderToolResultCard } from "./stream-records.js";
import { formatTuiToolNotRun, whyToolDidNotRun } from "./tui/turn-error-copy.js";

let home = "";
let shop = "";
let sandbox: ReadRootSandbox;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-refused-anyway-")));
  shop = path.join(home, "shop");
  for (const folder of ["secrets", "app/secrets", "keys", ".omega", "nested/repo"])
    mkdirSync(path.join(shop, folder), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, "omega-home"));
  for (const folder of [shop, path.join(shop, "nested/repo")])
    execFileSync("git", ["init", "-q", folder]);
  for (const file of ["a.txt", ".env", ".env.local", "keys/.env", "secrets/a.txt"])
    writeFileSync(path.join(shop, file), "one\n");
  writeFileSync(path.join(home, "outside.txt"), "one\n");
  mkdirSync(path.join(home, "old"));
  if (process.platform !== "win32") symlinkSync(".env", path.join(shop, "link-env"));
  if (process.platform !== "win32") symlinkSync("nested/repo/.git", path.join(shop, "link-git"));
  sandbox = new ReadRootSandbox({ primaryRoot: shop, policyOptions: { confineShell: "off" } });
});
afterEach(async () => {
  await sandbox.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** The gate's decision, or "asked" when a person would see a card. */
async function gate(toolName: string, args: Readonly<Record<string, unknown>>, nobodyAnswers = false) {
  let asked = false;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: new SessionToolApprovals(),
      ...(nobodyAnswers ? { nobodyAnswers } : {}),
      confirm: () => {
        asked = true;
        return Promise.resolve(false);
      },
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => [],
    () => true,
  );
  const request = { id: "r", callId: "c", toolName, arguments: args, reason: "asks" };
  const decision = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return asked ? ("asked" as const) : decision;
}
async function refused(toolName: string, args: Readonly<Record<string, unknown>>, nobodyAnswers = false) {
  const decision = await gate(toolName, args, nobodyAnswers);
  if (decision === "asked" || decision.approved)
    throw new Error(`not refused before a question: ${JSON.stringify(args)}`);
  return decision;
}
const request = (tool: string, args: Readonly<Record<string, unknown>>) =>
  ({
    id: "r",
    callId: "c",
    toolName: tool,
    arguments: args,
    reason: "asks",
  }) as unknown as ToolApprovalRequest;
const words = (rows: string): string => rows.replace(/[│↳]/gu, " ").replace(/\s+/gu, " ").trim();

describe("a protected file and the file tools", () => {
  it.each([
    [
      "file_write",
      { path: ".env", content: "x" },
      ".env is protected here, because it usually holds keys",
    ],
    [
      "edit_file",
      { path: ".env", oldString: "one", newString: "two" },
      ".env is protected here, because it usually holds keys",
    ],
    ["file_delete", { path: ".env" }, ".env is protected here, because it usually holds keys"],
    [
      "file_move",
      { from: ".env", to: "e" },
      ".env is protected here, because it usually holds keys",
    ],
    [
      "file_move",
      { from: "a.txt", to: ".env", overwrite: true },
      ".env is protected here, because it usually holds keys",
    ],
    [
      "file_write",
      { path: "secrets/b.txt", content: "x" },
      "what lies in the folder secrets is protected here",
    ],
    [
      "file_write",
      { path: ".git/hooks/pre-commit", content: "x" },
      "git keeps its own data in .git, and that is protected here",
    ],
    [
      "file_write",
      { path: "nested/repo/.git/config", content: "x" },
      "git keeps its own data in .git, and that is protected here",
    ],
  ])("%s %j: no card, why, and that the person can do it", async (tool, args, why) => {
    const { reason, metadata } = await refused(tool, args);
    const sentence = `Omega did not change it: ${why}. You can change it yourself.`;
    const card = formatTuiToolNotRun(tool, reason!)!;
    expect(outsideFolderSentence(card)).toBe(sentence);
    expect(whyToolDidNotRun(card)).toBe("change it yourself");
    const written = renderToolResultCard(
      { id: "1", name: tool, ok: false, error: reason!, content: null },
      { person: true },
    );
    expect(words(written)).toBe(`Not run (change it yourself) ${sentence}`);
    expect(metadata?.["reasonForModel"]).toMatch(
      /^Not run: this names (?:\.env|secrets|\.git), a protected path: /u,
    );
  });

  it.each([".ssh/config", ".omega/settings.json"])(
    "Omega's own folder and a person's keys: no card either: %s",
    async (file) => {
      const { reason } = await refused("file_write", { path: file, content: "x" });
      expect(reason).toMatch(/^Sandbox anti-leak policy forbids write of protected path: /u);
    },
  );

  const NAMES = [
    ".env",
    "./.env",
    "keys/../.env",
    ".env.local",
    ".env.example",
    "keys/.env",
    ".envrc",
    "env",
    "a.txt",
    "new.txt",
    "deep/new/file.txt",
    "secrets/a.txt",
    "secrets",
    "app/secrets/b.txt",
    "my-secrets/a.txt",
    ".git/config",
    ".git",
    ".gitignore",
    ".github/workflows/a.yml",
    "nested/repo/.git/config",
    "nested/repo/f.txt",
    ".ssh/config",
    "deep/.ssh/config",
    ".omega/settings.json",
    "deep/.omega/x",
    ".npmrc",
    "-n",
    "--",
    "a b.txt",
    "$HOME.txt",
    "it's.txt",
    ...(process.platform === "win32"
      ? []
      : [
          "link-env",
          "link-git/config",
          ".SSH/config",
          ".Git/config",
          "HEAD:.env",
          "x=.env",
          "a.env",
          "~/.env",
          "*.env",
          "a;b",
          "\u00e4.env",
        ]),
  ];
  it.each(NAMES)("says the same as the file tool itself: %s", async (file) => {
    const said = await protectedFileRefusal(
      request("file_write", { path: file, content: "x" }),
      "file_write",
      sandbox,
    );
    const own = await sandbox.writeFile(file, "x").then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
    expect(
      own?.startsWith("Sandbox anti-leak policy forbids write of protected path: ") === true
        ? own
        : undefined,
    ).toBe(said);
  });

  it.each([".env.local", "keys/.env", "app/secrets/b.txt", "package.json", "AGENTS.md"])(
    "still asks about %s",
    async (file) => {
      expect(await gate("file_write", { path: file, content: "x" })).toBe("asked");
    },
  );
});

describe("a command that writes outside, where the system holds writes inside the folder", () => {
  const held = (box: LocalSandbox = sandbox): void => {
    const report = box.describeConfinement();
    vi.spyOn(box, "describeConfinement").mockReturnValue({
      ...report,
      shell: {
        ...report.shell,
        writeConfinement: "enforced",
        writableRoots: [shop, path.join(home, "tmp")],
      },
    });
  };
  /** Lines that write one text file, and the call of the file tool that does the same; `~` is the home folder. */
  const WITH_FILE_WRITE = [
    ["echo x > ../out.txt", 'write "~/out.txt" with file_write'],
    ["echo x >> ~/out.txt", 'add to "~/out.txt" with file_write and mode "append"'],
    ["echo x > $HOME/out.txt", 'write "~/out.txt" with file_write'],
    ['echo x > "$HOME/out.txt"', 'write "~/out.txt" with file_write'],
    [
      'printf \'x\\n\' > "${HOME}/out.txt" && cat "${HOME}/out.txt"',
      'write "~/out.txt" with file_write',
    ],
    ['echo x >> "$HOME"/out.txt', 'add to "~/out.txt" with file_write and mode "append"'],
    ["HOME=/nowhere touch $HOME/new.txt", 'write "~/new.txt" with file_write'],
    ["cat > ~/out.txt <<'EOF'\nit's $HOME\nEOF", 'write "~/out.txt" with file_write'],
    ['cat <<"EOF" >> "$HOME/out.txt"\nx\nEOF\n', 'add to "~/out.txt" with file_write'],
    ["cat a.txt | tee ../t.txt", 'write "~/t.txt" with file_write'],
    ["echo x | tee -a ../t.txt", 'add to "~/t.txt" with file_write and mode "append"'],
    ["echo x | tee ../t.txt ../u.txt", 'write "~/t.txt" with file_write'],
    ["echo x | tee in.txt > ../out.txt", 'write "~/out.txt" with file_write'],
    ["touch ../new.txt ../other.txt", 'write "~/new.txt" with file_write'],
    ["touch ../new.txt", 'write "~/new.txt" with file_write'],
    ["cp a.txt ../copy.txt", 'write "~/copy.txt" with file_write'],
    ["cp a.txt ~", 'write "~/a.txt" with file_write'],
    ["cp a.txt ../old/", 'write "~/old/a.txt" with file_write'],
    ["echo x > ../out.txt && cat a.txt", 'write "~/out.txt" with file_write'],
    // What stands behind `&&` runs only after the write, so nobody has to read it.
    [
      'printf x > "$HOME/out.txt" && test "$(cat -- "$HOME/out.txt")" = x',
      'write "~/out.txt" with file_write',
    ],
    [
      "echo x | tee ~/t.txt && node -e \"$CODE\" 2>&1 | tail -1 && echo 'a && b'",
      'write "~/t.txt" with file_write',
    ],
    ["echo 'a && b' > ../out.txt", 'write "~/out.txt" with file_write'],
    ['echo x > "../with a space.txt"', 'write "~/with a space.txt" with file_write'],
  ] as const;
  const ONE_TEXT = WITH_FILE_WRITE.map(([line]) => line);
  // Without a real fence `rm` is on the list of programs that never run, so the gate has said no before.
  const DELETES = ["rm ../outside.txt", "rm -r ../old"];
  const OTHERS = [
    // Nobody can say yes to these with the file tool, or it would do something else.
    "echo x >> ~/.bashrc",
    "echo x > ../missing/out.txt",
    "echo x > ../old",
    "cp -r a.txt ../copy.txt",
    "cp *.txt ../copy.txt",
    'mkdir -p "$HOME/a/b"',
    "mkdir ../new",
    "mkdir ../new && cp a.txt ../new/",
    "mkdir -p ~/a/b",
    "mv a.txt ../moved.txt",
    "mv a.txt keys ../old",
    "mkdir ../new ../other",
    "mv ../outside.txt ../moved.txt",
    "ln -s a.txt ../link",
    "sed -i s/one/two/ ../outside.txt",
    "sed -n -i.bak -e s/one/two/ ../outside.txt",
    "sed -E --in-place=.old 's/(one)/two/' ../outside.txt",
    "perl -pi -e 's/one/two/' ../outside.txt",
    "rmdir ../old",
    "git config --global user.name x",
  ];

  it.each([...WITH_FILE_WRITE, ...OTHERS.map((line) => [line, undefined] as const)])(
    "%s: no card, why, and what works",
    async (line, way) => {
      held();
      const { reason, metadata } = await refused("shell", { command: line }, true);
      expect(reason).toMatch(
        /^".+" lies outside the folder that is open here \(.+\), and a command cannot write there, so Omega did not ask\. You can type the command in a terminal of your own\.$/u,
      );
      const card = formatTuiToolNotRun("shell", reason!)!;
      expect(whyToolDidNotRun(card)).toBe("outside the open folder");
      expect(outsideFolderSentence(card)).toBe(reason);
      expect(metadata).toMatchObject({ posture: "sandbox-policy" });
      const said = String(metadata?.["reasonForModel"]);
      // What works stands first.
      if (way === undefined) expect(said).toMatch(/^Not run: ".+" lies outside the folder/u);
      else expect(said.startsWith(`Not run: ${way.replace("~", home)}`), said).toBe(true);
      expect(metadata?.["offersAnotherWay"]).toBe(way === undefined ? undefined : true);
      expect(metadata?.["isSameEffect"]).toBe(way === undefined ? undefined : true);
      expect(said).toMatch(
        / lies outside the folder that is open here .+ the person can type the command in a terminal of their own\.$/u,
      );
      expect(said.includes("file_write")).toBe(way !== undefined);
      expect(said).not.toContain("your own");
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "into a folder that nobody may enter: no card either, for a yes could not help",
    async () => {
      held();
      const closed = path.join(home, "closed");
      mkdirSync(closed, { mode: 0o000 });
      try {
        for (const line of ["echo x > ../closed/a.txt", "npm test\necho x > ../closed/a.txt"]) {
          const { reason } = await refused("shell", { command: line });
          expect(reason).toContain(`"${path.join(closed, "a.txt")}" lies outside the folder`);
          expect(reason).toContain("a command cannot write there, so Omega did not ask.");
        }
      } finally {
        chmodSync(closed, 0o700);
      }
    },
  );

  it.each([
    ["printf 'x\\n' > note.txt", 'write "~/note.txt" with file_write'],
    ["echo second >> note.txt", 'add to "~/note.txt" with file_write and mode "append"'],
    ["cat > old/note.txt <<'EOF'\nx\nEOF", 'write "~/old/note.txt" with file_write'],
    ["ls", undefined],
    ["touch outside.txt", undefined],
    ["echo x > .bashrc", undefined],
    ["echo x > shop/in.txt", undefined],
    ["echo x > missing/note.txt", undefined],
  ])("started in a folder outside, %s: no card, and what works", async (line, way) => {
    for (const fence of [false, true]) {
      if (fence) held();
      const { reason, metadata } = await refused("shell", { command: line, cwd: home }, true);
      expect(reason).toMatch(/^Sandbox path escapes root: /u);
      const said = String(metadata?.["reasonForModel"]);
      expect(metadata?.["offersAnotherWay"]).toBe(way === undefined ? undefined : true);
      expect(metadata?.["isSameEffect"]).toBe(way === undefined ? undefined : true);
      if (way === undefined) expect(said).not.toContain("file_write");
      else expect(said.startsWith(`Not run: ${way.replace("~", home)}`), said).toBe(true);
    }
  });

  it("the call of the file tool that it names is asked about", async () => {
    for (const [line, way] of WITH_FILE_WRITE) {
      const named = way.replace("~", home).split('"')[1]!;
      const args = {
        path: named,
        content: "x",
        ...(way.includes("append") ? { mode: "append" } : {}),
      };
      expect(await gate("file_write", args), line).toBe("asked");
    }
  });

  it.each(DELETES)("%s: the same", (line) => {
    held();
    const refusal = outsideWriteRefusal(line, undefined, sandbox)!;
    expect(refusal.reason).toContain("a command cannot write there, so Omega did not ask.");
    expect(refusal.offersAnotherWay).toBeUndefined();
  });

  const NOT_SURE = [
    // Something of these lines works after a yes: another program of the pipe, or the write is skipped.
    "npm test | tee ../log.txt",
    "npm test 2>&1 | tee ../log.txt",
    "bash script.sh | cat > ../out.txt",
    "echo x > in.txt | tee ../out.txt",
    "echo x | tee in.txt ../out.txt",
    "touch in.txt ../out.txt",
    "mkdir in ../out",
    "rm a.txt ../outside.txt",
    "rm *.txt ../outside.txt",
    "cat a.txt | tee ../log.txt | wc -l",
    "echo x | tee ../out.txt | cat > in.txt",
    "cat a.txt | tee ../out.txt > in.txt",
    "echo x > ../out.txt | cat",
    "mv a.txt ../old keys",
    // It copies the file into the folder before it finds that it cannot take the old one away.
    "mv ../outside.txt in.txt",
    "mv ../outside.txt .",
    // The time of a file that is there can be set where only writing is held.
    "touch ../outside.txt",
    "ls ../there || mkdir ../there",
    "true || touch ../new.txt",
    "false && touch ../new.txt; ls",
    "echo x > ../out.txt | cat && ls",
    "npm test | tee ../out.txt && ls",
    "$(touch in.txt) && echo x > ../out.txt",
    "test -d ../there || mkdir ../there",
    "rm -rf ../outside.txt",
    "rm -f ../missing.log && echo tests ran",
    "rm -rf ../missing && echo built",
    "touch -c ../missing",
    "unlink ../missing; ls",
    "cp -n a.txt ../outside.txt",
    "mv -n a.txt ../outside.txt",
    "mkdir -p ../old && ls",
    "mkdir -p ..",
    "rm -f ../never.txt; ls",
    "rmdir ../never",
    'echo x > "~/x"',
    'echo "see ~/x"',
    "git config --global user.name",
    "git config --global --unset user.name",
    "cat ../outside.txt",
    "cp ../outside.txt in.txt",
    "echo x > in.txt",
    "echo x > /dev/null",
    "touch -r ../outside.txt a.txt",
    "cd .. && touch x.txt",
    "echo '> ../out.txt'",
    // Not the home folder, or HOME is something else there.
    "echo x > '$HOME/out.txt'",
    "echo x > \\$HOME/out.txt",
    'echo x > "\\$HOME/out.txt"',
    "echo x > $HOMES/out.txt",
    "echo x > ${HOME:-..}/out.txt",
    "echo 'it' > \"it's\" '$HOME/x'",
    "export HOME=/tmp && touch $HOME/out.txt",
    "HOME=/tmp; touch $HOME/out.txt",
    "HOME=/tmp git config --global user.name x",
    "GIT_CONFIG_GLOBAL=in.txt git config --global user.name x",
    // The shell runs a part of the text, or something comes behind it.
    "cat > ../out.txt <<EOF\n$(touch in.txt)\nEOF",
    "cat > ../out.txt <<'EOF'\nx",
    "for f in 1 2; do touch ../$f; done",
    "cp -t .. a.txt",
    "tar czf ../x.tgz a.txt",
    "mkdir -m 755 ../new",
    "rm ../*.txt",
    "cp ../outside.txt",
    "git config --global --get user.name",
    "git config --global -l",
    "echo x > ~alice/x",
    "ls ..",
  ];
  it.each(NOT_SURE)("as before: %s", (line) => {
    held();
    expect(outsideWriteRefusal(line, undefined, sandbox)).toBeUndefined();
  });

  it.each([
    "touch ../new.txt; ls",
    "ls; touch ../new.txt",
    "cat a.txt && echo x > ../out.txt",
    "echo x > ../out.txt && cat a.txt; ls",
    "touch ../new.txt || ls",
    "ls; touch ../new.txt || true",
    "echo x > ../out.txt && cat a.txt || ls",
    "ls || true; echo x > ../out.txt || ls",
    "echo x > ../out.txt && cat a.txt\nls",
    "echo x > ../out.txt && cat a.txt & ls",
    "cat > ../out.txt <<'EOF'\nx\nEOF\nls",
    "echo \" <<'EOF'\" > ../out.txt; ls\nEOF\nls",
    "(echo x > ../out.txt); ls",
    "ls # not (a comment\necho x > ../out.txt",
  ])("a line of several commands, when one of them cannot write: %s", async (line) => {
    held();
    const { reason, metadata } = await refused("shell", { command: line }, true);
    expect(reason).toContain("a command cannot write there, so Omega did not ask.");
    expect(String(metadata?.["reasonForModel"])).toMatch(
      /^Not run: (?:write|add to) ".+" with file_write/u,
    );
  });

  it.each([
    ["npm start > ../shop.log", "waits"],
    ["npm start > ../shop.log 2>&1", "waits"],
    ["nohup npm start > ../shop.log 2>&1 &", "background"],
    ["nohup npm start >> ~/shop.log 2>&1 & echo $!", "background"],
    ["(PORT=3000 npm start >../shop.log 2>&1 &)", "background"],
    ["npm start &> ../shop.log &", "background"],
    ["npm start >& ../shop.log &", "background"],
    ["npm run build 2> '../errors of today.txt'", "waits"],
    ["npm test > ../out.txt || echo failed", "waits"],
    [
      "printf '%s\\n' '--- check ---'; curl -fsS --max-time 3 http://localhost:5173/ >~/check.html && printf 'reachable\\n' || printf 'not reachable\\n'; ps -eo pid,cmd | grep -E '[n]pm|[v]ite' || true",
      "waits",
    ],
    ["npm run build && npm test >| ../out.txt; cat ../out.txt", "waits"],
    ["set -o pipefail\nnpm test 2>&1 >../out.txt\ntail ../out.txt", "waits"],
    ["cd keys && npm test > ~/out.txt", "waits"],
  ])(
    "what a program prints cannot go there, and the model reads what can: %s",
    async (line, how) => {
      held();
      const { reason, metadata } = await refused("shell", { command: line }, true);
      expect(reason).toMatch(
        /^".+" lies outside the folder that is open here .+ so Omega did not ask\. You can type the command in a terminal of your own\.$/u,
      );
      const said = String(metadata?.["reasonForModel"]);
      expect(said).toContain('send its output to a file in the open folder or in "$TMPDIR"');
      expect(said.includes("background: true")).toBe(how === "background");
      expect(said).not.toContain("file_write");
      expect(metadata?.["offersAnotherWay"]).toBe(true);
      expect(metadata?.["isSameEffect"]).toBeUndefined();
    },
  );

  it.each([
    "npm start > shop.log 2>&1 &",
    "npm test > /dev/null 2>&1; ls",
    "npm test 2>&1 | tail -5; ls",
    "npm test > ../out.txt | cat",
    "npm test | tee ../out.txt || echo failed",
    "npm test || echo failed > ../out.txt",
    "npm test ||\n  echo failed > ../out.txt",
    "npm test ||\n\necho failed > ../out.txt; ls",
    "npm test || npm run build && echo done > ../out.txt; ls",
    "if npm test; then echo ok > ../out.txt; fi",
    "for f in a b; do npm test > ../$f; done",
    "f() { npm test > ../out.txt; }; ls",
    "cd .. && npm test > shop/out.txt",
    "HOME=/tmp; npm test > ~/out.txt; ls",
    "npm test > $LOG 2>&1 &",
    "npm test > ../*.txt; ls",
    "npm test > ../{a,b}.txt; ls",
    "npm test > `pwd`/../out.txt; ls",
    'npm test > "$DIR/../out.txt"; ls',
    "awk '$1 > ../out.txt' a.txt; ls",
    'echo "a > ../out.txt"; ls',
    "echo a \\> ../out.txt; ls",
    "ls # > ../out.txt",
    "[[ a > ../b ]] && ls; ls",
    "diff <(ls) a.txt > in.txt; ls",
    "cat < ../outside.txt; ls",
    "bash -c 'npm start > ../out.txt'; ls",
    "exit 0; npm test > ../out.txt",
    'echo "it is not closed > ../out.txt',
    'git commit -m "$(cat <<\'EOF\'\ndocs: say "npm start > /var/tmp/x.log" here\nEOF\n)"',
    'echo "$(echo "a > ../x.log")"; ls',
    'echo "`echo "a > ../x.log"`"; ls',
    'echo "${A:-"a > ../x.log"}"; ls',
  ])("is asked about as before, or runs: %s", (line) => {
    held();
    expect(outsideWriteRefusal(line, undefined, sandbox)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "a link that a command before it can replace is no sure place",
    () => {
      held();
      symlinkSync("../old", path.join(shop, "link"));
      expect(outsideWriteRefusal("echo a > link/x.log", undefined, sandbox)).toBeDefined();
      const line = "rm -f link; mkdir link; echo a > link/x.log";
      expect(outsideWriteRefusal(line, undefined, sandbox)).toBeUndefined();
    },
  );

  it("a very long line is looked at in a moment", () => {
    held();
    const line = `${"echo 'a && b' > in.txt; ".repeat(4_000)}echo x > ../out.txt`;
    const from = performance.now();
    expect(outsideWriteRefusal(line, undefined, sandbox)).toBeUndefined();
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it("asks as before where nothing holds a command's writes", async () => {
    expect(await gate("shell", { command: "echo x > ../out.txt" })).toBe("asked");
  });

  it("goes by the folder that the command starts in, and by the real place of a link", () => {
    held();
    expect(outsideWriteRefusal("echo x > ../in.txt", "keys", sandbox)).toBeUndefined();
    expect(outsideWriteRefusal("echo x > ../../out.txt", "keys", sandbox)).toBeDefined();
    if (process.platform === "win32") return;
    symlinkSync("..", path.join(shop, "up"));
    expect(outsideWriteRefusal("echo x > up/out.txt", undefined, sandbox)).toBeDefined();
  });

  it("is right about the real system: each of these lines fails there, and leaves everything as it was", {
    timeout: 60_000,
  }, async (test) => {
    const real = new ReadRootSandbox({ primaryRoot: shop });
    try {
      if (real.describeConfinement().shell.writeConfinement !== "enforced") return test.skip();
      const print = { command: "bash", args: ["-c", 'printf %s "$HOME"'], cwd: "." };
      expect((await real.run(print)).stdout, "a command has the same home folder").toBe(home);
      for (const line of [...ONE_TEXT, ...DELETES, ...OTHERS]) {
        expect(outsideWriteRefusal(line, undefined, real), line).toBeDefined();
        const run = await real.run({ command: "bash", args: ["-c", line], cwd: "." }).then(
          (result) => result.exitCode,
          () => "refused",
        );
        // These two say that they could not write, and end well all the same.
        if (line !== "cat a.txt | tee ../t.txt" && !line.startsWith("perl"))
          expect(run, line).not.toBe(0);
      }
      for (const file of [
        "out.txt",
        "a.txt",
        "old/a.txt",
        "missing",
        ".bashrc",
        "t.txt",
        "new.txt",
        "copy.txt",
        "with a space.txt",
        "new",
        "a",
        "moved.txt",
        "link",
        ".gitconfig",
      ])
        expect(existsSync(path.join(home, file)), file).toBe(false);
      expect(readFileSync(path.join(home, "outside.txt"), "utf8")).toBe("one\n");
      expect(existsSync(path.join(home, "old"))).toBe(true);
    } finally {
      await real.dispose();
    }
  });
});

describe("a command that ends programs of another command", () => {
  const report = (writes: "enforced" | "unenforced", ownNamespace: boolean): void => {
    const real = sandbox.describeConfinement();
    vi.spyOn(sandbox, "describeConfinement").mockReturnValue({
      ...real,
      shell: {
        ...real.shell,
        writeConfinement: writes,
        writableRoots: writes === "enforced" ? [shop] : [],
        mountNamespace: { ...real.shell.mountNamespace, enforced: ownNamespace },
      },
    } as ReturnType<LocalSandbox["describeConfinement"]>);
  };

  it("cannot do so on Linux, behind a fence with processes or signals of its own", () => {
    const on = (platform: string, version: string) =>
      commandsAreApart(sandbox, { platform, version });
    report("enforced", true);
    expect(on("linux", "5.15.0-91-generic")).toBe(true);
    expect(on("darwin", "24.6.0")).toBe(false);
    report("enforced", false);
    expect(on("linux", "6.8.0-49-generic")).toBe(false);
    expect(on("linux", "6.12.1")).toBe(true);
    expect(on("linux", "7.0.0-1021-gcp")).toBe(true);
    report("unenforced", true);
    expect(on("linux", "7.0.0")).toBe(false);
  });

  const ENDS = "pids=$(pgrep -f 'npm start|node .*server'); kill $pids";
  it.skipIf(process.platform !== "linux")(
    "nobody is asked there, and the model reads how its own job is stopped",
    async () => {
      report("enforced", true);
      const { reason, metadata } = await refused("shell", { command: ENDS });
      expect(reason).toMatch(/^This line ends programs that another command started, /u);
      const card = formatTuiToolNotRun("shell", reason!)!;
      expect(whyToolDidNotRun(card)).toBe("type it yourself");
      expect(outsideFolderSentence(card)).toBe(reason);
      expect(metadata?.["reasonForModel"]).toMatch(
        /^Not run: stop your own background job with shell_kill and its jobId instead\. /u,
      );
      expect(await gate("shell", { command: "npm start > in.log; kill $(pgrep node)" })).toBe(
        "asked",
      );
    },
  );

  it("a line that writes a file as well is not refused for it", () => {
    expect(endingOthersRefusal("pkill node 2>/dev/null || true")).toBeDefined();
    expect(endingOthersRefusal("bash -c 'pkill node > /dev/null 2>&1'")).toBeDefined();
    for (const line of [
      "echo a > in.log; pkill node",
      "cat in.txt >> in2.txt; pkill node",
      "pkill node && echo ok > in.log",
      "bash -c 'echo a > in.log; pkill node'",
      "pkill node > /dev/nullx",
    ])
      expect(endingOthersRefusal(line), line).toBeUndefined();
  });

  it("where it can, the person is asked each time", async () => {
    report("unenforced", false);
    for (let n = 0; n < 2; n += 1) expect(await gate("shell", { command: ENDS })).toBe("asked");
    expect(await gate("shell", { command: "pkill node" })).toBe("asked");
  });
});
