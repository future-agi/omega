/** No question about a call that is refused whatever anybody answers, and a question about everything else, as before. */
import { execFileSync } from "node:child_process";
import {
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
import { outsideWriteRefusal, protectedFileRefusal } from "./refused-anyway.js";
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
async function gate(toolName: string, args: Readonly<Record<string, unknown>>) {
  let asked = false;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: new SessionToolApprovals(),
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
async function refused(toolName: string, args: Readonly<Record<string, unknown>>) {
  const decision = await gate(toolName, args);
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
  const ONE_TEXT = [
    "echo x > ../out.txt",
    "echo x >> ~/.bashrc",
    "cat a.txt | tee ../t.txt",
    "touch ../new.txt",
    "cp a.txt ../copy.txt",
    "echo x > ../out.txt && cat a.txt",
    'echo x > "../with a space.txt"',
  ];
  // Without a real fence `rm` is on the list of programs that never run, so the gate has said no before.
  const DELETES = ["rm ../outside.txt", "rm -r ../old"];
  const OTHERS = [
    "mkdir ../new",
    "mkdir ../new && cp a.txt ../new/",
    "mkdir -p ~/a/b",
    "mv a.txt ../moved.txt",
    "mv ../outside.txt in.txt",
    "ln -s a.txt ../link",
    "rmdir ../old",
    "git config --global user.name x",
  ];

  it.each([
    ...ONE_TEXT.map((line) => [line, true] as const),
    ...OTHERS.map((line) => [line, undefined] as const),
  ])("%s: no card, why, and what works", async (line, way) => {
    held();
    const { reason, metadata } = await refused("shell", { command: line });
    expect(reason).toMatch(
      /^".+" lies outside the folder that is open here \(.+\), and a command cannot write there, so Omega did not ask\. You can type the command in a terminal of your own\.$/u,
    );
    const card = formatTuiToolNotRun("shell", reason!)!;
    expect(whyToolDidNotRun(card)).toBe("outside the open folder");
    expect(outsideFolderSentence(card)).toBe(reason);
    expect(metadata).toMatchObject({ posture: "sandbox-policy" });
    expect(metadata?.["offersAnotherWay"]).toBe(way);
    const said = String(metadata?.["reasonForModel"]);
    expect(said).toMatch(
      /^Not run: ".+" lies outside the folder that is open here .+ the person can type the command in a terminal of their own\.$/u,
    );
    expect(said.includes("file_write")).toBe(way === true);
    expect(said).not.toContain("your own");
  });

  it.each(DELETES)("%s: the same", (line) => {
    held();
    const refusal = outsideWriteRefusal(line, undefined, sandbox)!;
    expect(refusal.reason).toContain("a command cannot write there, so Omega did not ask.");
    expect(refusal.offersAnotherWay).toBeUndefined();
  });

  const NOT_SURE = [
    // Something of these lines works after a yes: it is behind the write, before it, or the write is skipped.
    "touch ../new.txt; ls",
    "touch ../new.txt || ls",
    "cat a.txt && echo x > ../out.txt",
    "ls ../there || mkdir ../there",
    "true || touch ../new.txt",
    "false && touch ../new.txt; ls",
    "echo x > ../out.txt | cat && ls",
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
    "echo x > $HOME/out.txt",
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
      for (const line of [...ONE_TEXT, ...DELETES, ...OTHERS]) {
        expect(outsideWriteRefusal(line, undefined, real), line).toBeDefined();
        const run = await real.run({ command: "bash", args: ["-c", line], cwd: "." }).then(
          (result) => result.exitCode,
          () => "refused",
        );
        if (line !== "cat a.txt | tee ../t.txt") expect(run, line).not.toBe(0);
      }
      for (const file of [
        "out.txt",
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
