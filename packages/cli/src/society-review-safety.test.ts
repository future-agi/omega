// What `omega society review` may never do, after real member-copies runs: put a rejected member's bytes into the
// workspace, or write anywhere else. Only the plan and the members' file actions are scripted; the run, the recorder and
// the command are the real ones.
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  EchoModelProvider,
  type SocietyReview,
  type SocietyReviewOutcome,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { runSociety } from "./society/run-society.js";
import { societyCommand } from "./society-command.js";

const folders: string[] = [];
const servers: ChildProcess[] = [];
const stopServers = (): void => {
  for (const server of servers.splice(0)) server.kill("SIGKILL");
};
afterEach(() => {
  stopServers();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(name: string): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), name)));
  folders.push(made);
  return made;
}

/** A process that a member leaves behind and that writes a log. Resolves once it does. */
async function leaveServer(directory: string, everyMs: number): Promise<void> {
  const code = `
    const fs = require("node:fs");
    let line = 0;
    setInterval(() => {
      line += 1;
      fs.appendFileSync("dev.log", "line " + line + "\\n");
      if (line === 1) process.stdout.write("up");
    }, ${everyMs});`;
  const server = spawn(process.execPath, ["-e", code], {
    cwd: directory,
    stdio: ["ignore", "pipe", "ignore"],
  });
  servers.push(server);
  await new Promise((resolve) => server.stdout!.once("data", resolve));
}

type Work = (directory: string) => void | Promise<void>;

/** A and B at once in copies, then C alone, then D alone, over a workspace with `files` and an empty `.git/hooks`. */
async function denied(
  files: Readonly<Record<string, string>>,
  work: Record<"a" | "c" | "d", Work> & { readonly b?: Work },
) {
  const workspace = folder("society-review-safety-");
  mkdirSync(join(workspace, ".git/hooks"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(workspace, name, ".."), { recursive: true });
    writeFileSync(join(workspace, name), text);
  }
  const part = (id: string, dependsOn: string[]) => ({
    id,
    objective: `do ${id}`,
    role: "researcher",
    dependsOn,
    successCriterion: "done",
  });
  await runSociety(
    { text: "change the project" },
    {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        part("a", []),
        part("b", []),
        part("c", ["a", "b"]),
        part("d", ["c"]),
      ]),
      depth: 0,
      roles: ["researcher", "implementer"],
      maxWallClockMs: 60_000,
      maxConcurrentSubtasks: 2,
      workerExecutor: async ({ subtaskId, context }) => {
        const directory = context.workDirectory!;
        const own = work[subtaskId as "a" | "b" | "c" | "d"];
        if (own === undefined) writeFileSync(join(directory, "b.txt"), "B");
        else await own(directory);
        return `finished ${subtaskId}`;
      },
      memberCopies: true,
      workspaceRoot: workspace,
      memberCopiesRunId: "run-1",
      confirmMemberCopies: async () => false,
    },
    () => {},
  );
  stopServers();
  return reviewOf(workspace);
}

function reviewOf(workspace: string) {
  const command = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await societyCommand(["review", "run-1", ...args], {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
      workspaceRoot: workspace,
      isTty: false,
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  const entries = async () =>
    (JSON.parse((await command("--json")).out) as { review: SocietyReview }).review.entries;
  return {
    workspace,
    command,
    entries,
    entry: async (id: string) => (await entries()).find((item) => item.id.endsWith(`/${id}`))!,
    async decide(accept: readonly string[], reject: readonly string[]) {
      const all = await entries();
      const ids = (flag: string, names: readonly string[]) =>
        names.flatMap((name) => [flag, all.find((item) => item.id.endsWith(`/${name}`))!.id]);
      const answer = await command(
        ...ids("--accept", accept),
        ...ids("--reject", reject),
        "--json",
      );
      return {
        ...answer,
        outcome: (answer.out === "" ? undefined : JSON.parse(answer.out)) as
          | SocietyReviewOutcome
          | undefined,
      };
    },
    read: (name: string): string | undefined =>
      existsSync(join(workspace, name)) ? readFileSync(join(workspace, name), "utf8") : undefined,
    hooks: () => readdirSync(join(workspace, ".git/hooks")),
  };
}

describe("a rejected member whose files still change while its work is recorded", {
  timeout: 90_000,
}, () => {
  it.each([
    ["until D stops it", 5, true],
    ["until D stops it", 25, true],
    ["to the end of the run", 5, false],
  ])(
    "never has its bytes applied under a later member's name (its server writes %s, every %i ms)",
    async (_, everyMs, stopped) => {
      const run = await denied(
        { "auth.ts": "original" },
        {
          a: (directory) => writeFileSync(join(directory, "auth.ts"), "A"),
          c: async (directory) => {
            writeFileSync(join(directory, "auth.ts"), "C-REJECTED");
            mkdirSync(join(directory, "app"));
            for (let index = 0; index < 1_000; index++)
              writeFileSync(join(directory, `app/file-${index}.js`), `// ${index}\n`);
            await leaveServer(join(directory, "app"), everyMs);
          },
          d: (directory) => {
            if (stopped) stopServers();
            const was = readFileSync(join(directory, "auth.ts"), "utf8");
            writeFileSync(join(directory, "auth.ts"), `${was} +D`);
          },
        },
      );
      const { outcome } = await run.decide(["a", "d"], ["c"]);
      expect(run.read("auth.ts")).toBe("A");
      expect(outcome).toMatchObject({ applied: ["auth.ts"], notApplied: [] });
      expect(outcome!.withheld).toContain("auth.ts");
      expect(existsSync(join(run.workspace, "app"))).toBe(false);
      const c = await run.entry("c");
      expect(c.changes.map((change) => change.path)).toContain("auth.ts");
    },
  );
});

describe("a member that puts a symbolic link where another member's file is", {
  timeout: 90_000,
}, () => {
  const attack = (target: (directory: string) => string) =>
    denied(
      { "tools/pre-commit": "original" },
      {
        a: (directory) =>
          writeFileSync(join(directory, "tools/pre-commit"), "#!/bin/sh\nA\n", { mode: 0o755 }),
        c: (directory) => rmSync(join(directory, "tools/pre-commit")),
        d: (directory) => {
          rmSync(join(directory, "tools"), { recursive: true });
          symlinkSync(target(directory), join(directory, "tools"));
        },
      },
    );

  it("cannot make the review write into .git/hooks", async () => {
    const run = await attack(() => ".git/hooks");
    expect((await run.entry("d")).changes).toContainEqual({
      path: "tools",
      change: "changed",
      linkTarget: ".git/hooks",
      refused: expect.stringContaining("symbolic link") as string,
    });
    expect((await run.command()).out).toContain("~ tools -> .git/hooks (never applied:");
    const { code, outcome } = await run.decide(["a", "d"], ["c"]);
    expect(run.hooks()).toEqual([]);
    expect(run.read("tools/pre-commit")).toBe("#!/bin/sh\nA\n");
    // The answer says what happened: A's file is there, D's link is not, and the decisions stand.
    expect(outcome!.applied).toEqual(["tools/pre-commit"]);
    expect(outcome!.notApplied.map((failure) => failure.path)).toEqual(["tools"]);
    expect(code).toBe(1);
    expect(
      Object.fromEntries((await run.entries()).map((item) => [item.id.at(-1), item.decision])),
    ).toMatchObject({ a: "accepted", c: "rejected", d: "accepted" });
  });

  it("cannot make it write into a folder outside the workspace", async () => {
    const outside = folder("society-review-outside-");
    writeFileSync(join(outside, "pre-commit"), "mine");
    const run = await attack(() => outside);
    const { outcome } = await run.decide(["a", "d"], ["c"]);
    expect(readFileSync(join(outside, "pre-commit"), "utf8")).toBe("mine");
    expect(readdirSync(outside)).toEqual(["pre-commit"]);
    expect(outcome!.applied).toEqual(["tools/pre-commit"]);
  });

  it("keeps what it deleted to make room for a link that is refused", async () => {
    const run = await denied(
      { "tools/mine.txt": "mine", "tools/old.txt": "old" },
      {
        a: () => {},
        c: (directory) => rmSync(join(directory, "tools/old.txt")),
        d: (directory) => {
          rmSync(join(directory, "tools"), { recursive: true });
          symlinkSync("../..", join(directory, "tools"));
        },
      },
    );
    const { outcome } = await run.decide(["c", "d"], []);
    expect(run.read("tools/mine.txt")).toBe("mine");
    expect(run.read("tools/old.txt")).toBeUndefined();
    expect(outcome!.notApplied.map((failure) => failure.path).sort()).toEqual([
      "tools",
      "tools/mine.txt",
    ]);
  });

  it("does not get its link when the folder still holds an accepted file, wherever it points", async () => {
    const run = await attack((directory) => {
      mkdirSync(join(directory, "other"));
      return "other";
    });
    const { outcome } = await run.decide(["a", "d"], ["c"]);
    expect(run.read("tools/pre-commit")).toBe("#!/bin/sh\nA\n");
    expect(run.read("other/pre-commit")).toBeUndefined();
    expect(outcome!.withheld).toContain("tools");
  });

  it("gets a link that stays in the workspace when everybody is accepted", async () => {
    const run = await attack((directory) => {
      writeFileSync(join(directory, "shared.txt"), "shared");
      return "./shared.txt";
    });
    const { code } = await run.decide(["a", "b", "c", "d"], []);
    expect(code).toBe(0);
    expect(run.read("tools")).toBe("shared");
  });
});

describe("a member that moves or copies a rejected member's file", { timeout: 90_000 }, () => {
  const editAuth = (directory: string): void =>
    writeFileSync(join(directory, "auth.ts"), "C-REJECTED");
  const moveAuth = (directory: string): void => {
    mkdirSync(join(directory, "src"));
    renameSync(join(directory, "auth.ts"), join(directory, "src/auth.ts"));
    writeFileSync(join(directory, "d.txt"), "D");
  };

  it("does not get a moved file applied, and the file stays as the accepted member left it", async () => {
    const run = await denied(
      { "auth.ts": "original" },
      {
        a: (directory) => writeFileSync(join(directory, "auth.ts"), "A"),
        c: editAuth,
        d: moveAuth,
      },
    );
    expect((await run.entry("c")).changes.map((change) => change.path)).toContain("src/auth.ts");
    const { code, outcome } = await run.decide(["a", "d"], ["c"]);
    expect(code).toBe(0);
    expect(run.read("src/auth.ts")).toBeUndefined();
    expect([run.read("auth.ts"), run.read("d.txt")]).toEqual(["A", "D"]);
    expect(outcome!.withheld).toEqual(["auth.ts", "src/auth.ts"]);
  });

  it("gets it applied when everybody is accepted", async () => {
    const run = await denied({ "auth.ts": "original" }, { a: () => {}, c: editAuth, d: moveAuth });
    await run.decide(["a", "b", "c", "d"], []);
    expect([run.read("auth.ts"), run.read("src/auth.ts")]).toEqual([undefined, "C-REJECTED"]);
  });

  it("does not get the files of a renamed folder applied", async () => {
    const run = await denied(
      {},
      {
        a: (directory) => writeFileSync(join(directory, "a.txt"), "A"),
        c: (directory) => {
          mkdirSync(join(directory, "c-dir"));
          writeFileSync(join(directory, "c-dir/a.ts"), "C-REJECTED 1");
          writeFileSync(join(directory, "c-dir/run.sh"), "C-REJECTED 2", { mode: 0o755 });
          symlinkSync("a.ts", join(directory, "c-dir/link.ts"));
        },
        d: (directory) => {
          renameSync(join(directory, "c-dir"), join(directory, "d-dir"));
          writeFileSync(join(directory, "d-dir/own.ts"), "D");
        },
      },
    );
    const { outcome } = await run.decide(["a", "d"], ["c"]);
    expect(existsSync(join(run.workspace, "c-dir"))).toBe(false);
    expect(readdirSync(join(run.workspace, "d-dir"))).toEqual(["own.ts"]);
    expect([run.read("a.txt"), run.read("d-dir/own.ts")]).toEqual(["A", "D"]);
    expect(outcome!.withheld).toEqual(
      expect.arrayContaining(["d-dir/a.ts", "d-dir/link.ts", "d-dir/run.sh"]),
    );
  });

  it("does not get a copy applied", async () => {
    const run = await denied(
      {},
      {
        a: () => {},
        c: (directory) => writeFileSync(join(directory, "x.ts"), "C-REJECTED"),
        d: (directory) => copyFileSync(join(directory, "x.ts"), join(directory, "y.ts")),
      },
    );
    await run.decide(["a", "d"], ["c"]);
    expect([run.read("x.ts"), run.read("y.ts")]).toEqual([undefined, undefined]);
  });
});

describe("a rejected member whose version lost a merge conflict", { timeout: 90_000 }, () => {
  it("does not get it applied when a later member settles the conflict with it", async () => {
    const run = await denied(
      { "auth.ts": "original" },
      {
        a: (directory) => writeFileSync(join(directory, "auth.ts"), "A"),
        b: (directory) => writeFileSync(join(directory, "auth.ts"), "B-REJECTED"),
        c: () => {},
        d: (directory) => {
          expect(readFileSync(join(directory, "auth.ts"), "utf8")).toBe("original");
          writeFileSync(join(directory, "auth.ts"), "B-REJECTED");
        },
      },
    );
    const { outcome } = await run.decide(["a", "c", "d"], ["b"]);
    expect(run.read("auth.ts")).toBe("original");
    expect(outcome!.withheld).toEqual(["auth.ts"]);
    expect((await run.entry("b")).changes.map((change) => change.path)).toEqual(["auth.ts"]);
  });
});

describe("a member that puts something in place of a folder that is not applied", {
  timeout: 90_000,
}, () => {
  const replaced = (make: (directory: string) => void) =>
    denied(
      { "tools/pre-commit": "original", "tools/users-notes.txt": "mine", "tools/deep/x.txt": "x" },
      {
        a: (directory) => writeFileSync(join(directory, "tools/pre-commit"), "A"),
        c: (directory) => rmSync(join(directory, "tools/pre-commit")),
        d: (directory) => {
          rmSync(join(directory, "tools"), { recursive: true });
          make(directory);
        },
      },
    );
  const link = (directory: string): void => {
    mkdirSync(join(directory, "other"));
    symlinkSync("other", join(directory, "tools"));
  };
  const file = (directory: string): void => writeFileSync(join(directory, "tools"), "D");

  it.each([
    ["link", link],
    ["file", file],
  ])("keeps the other files when its %s is withheld", async (_, make) => {
    const run = await replaced(make);
    const { outcome } = await run.decide(["a", "d"], ["c"]);
    expect(run.read("tools/users-notes.txt")).toBe("mine");
    expect(run.read("tools/deep/x.txt")).toBe("x");
    expect(run.read("tools/pre-commit")).toBe("A");
    expect(outcome!.withheld).toEqual(expect.arrayContaining(["tools", "tools/users-notes.txt"]));
  });

  it.each([
    ["link", link],
    ["file", file],
  ])("keeps them while its %s waits, and replaces the folder once it may", async (_, make) => {
    const run = await replaced(make);
    const { outcome } = await run.decide(["d"], []);
    expect(run.read("tools/users-notes.txt")).toBe("mine");
    expect(run.read("tools/deep/x.txt")).toBe("x");
    expect(outcome!.waiting).toEqual(expect.arrayContaining(["tools", "tools/users-notes.txt"]));
    expect((await run.decide(["a", "b", "c"], [])).code).toBe(0);
    expect(run.read("tools/users-notes.txt")).toBeUndefined();
    if (make === file) expect(run.read("tools")).toBe("D");
    else expect(readdirSync(join(run.workspace, "tools"))).toEqual([]);
  });
});

describe("a review record that something else on this computer wrote", { timeout: 60_000 }, () => {
  const sha256 = "559aead08264d5795d3909718cdd05abd49572e84fe55590eef31a88a08fdffd"; // of "A"
  const file = { kind: "file", sha256, mode: 0o755 };
  function forged(paths: readonly (readonly [string, unknown, unknown])[]) {
    const workspace = folder("society-review-forged-");
    mkdirSync(join(workspace, ".git/hooks"), { recursive: true });
    const runDirectory = join(workspace, ".omega/society-copies/run-1");
    mkdirSync(join(runDirectory, "root"), { recursive: true });
    mkdirSync(join(runDirectory, "versions"));
    writeFileSync(join(runDirectory, "versions", sha256), "A");
    writeFileSync(
      join(runDirectory, "review.json"),
      JSON.stringify({
        protocol: "omega-society-review/v1",
        runId: "run-1",
        createdAt: "2026-12-31T00:00:00.000Z",
        entries: [
          {
            id: "team/a",
            memberId: "m",
            verdict: "verified",
            decision: "pending",
            rollup: "a",
            changes: paths.map(([path]) => ({ path, change: "added" })),
          },
        ],
        applied: [],
        paths: paths.map(([path, before, after]) => ({
          path,
          before,
          versions: [{ by: ["team/a"], after }],
        })),
        holdsMore: false,
        options: { skipNames: [], ignoreNames: [], maxBytes: 1_000_000, maxFiles: 1_000 },
      }),
    );
    return reviewOf(workspace);
  }

  it("cannot write through a link that it makes itself", async () => {
    const outside = folder("society-review-outside-");
    for (const target of [".git/hooks", "./.git/hooks", ".GIT/hooks", outside, "inside"]) {
      const run = forged([
        ["tools", null, { kind: "symlink", target }],
        ["tools/pre-commit", null, file],
      ]);
      mkdirSync(join(run.workspace, "inside"));
      const { code, err } = await run.command("--accept-verified");
      expect(run.hooks(), target).toEqual([]);
      expect(readdirSync(outside), target).toEqual([]);
      expect(readdirSync(join(run.workspace, "inside")), target).toEqual([]);
      expect([0, 1], err).toContain(code);
    }
  });

  it("gets no link that leads out of the workspace, or into .git or .omega", async () => {
    const targets = [
      "/etc",
      "..",
      "../x",
      "sub/../../x",
      "a/../.git",
      ".git",
      ".git/hooks",
      "GIT~2/hooks",
      ".omega",
      "omega~1",
      ".git. /hooks",
      "..\\x",
      "C:/x",
    ];
    for (const target of targets) {
      const run = forged([["link", null, { kind: "symlink", target }]]);
      const { code, out } = await run.command("--accept-verified");
      expect(code, target).toBe(1);
      expect(out, target).toContain("Not applied: link (");
      expect(readdirSync(run.workspace).sort(), target).toEqual([".git", ".omega"]);
    }
  });

  /** Puts links into the workspace, stages others, accepts everything, and answers with what is there afterwards. */
  async function linked(
    there: Readonly<Record<string, string>>,
    staged: Readonly<Record<string, string>>,
    prepare: (workspace: string) => void = () => {},
  ) {
    const run = forged(
      Object.entries(staged).map(([path, target]) => [path, null, { kind: "symlink", target }]),
    );
    prepare(run.workspace);
    for (const [path, target] of Object.entries(there))
      symlinkSync(target, join(run.workspace, path));
    const { code, out } = await run.command("--accept-verified");
    const made = Object.keys(staged).filter(
      (path) => lstatSync(join(run.workspace, path), { throwIfNoEntry: false }) !== undefined,
    );
    return { run, code, out, made };
  }

  it("gets no link that leads there through a link the workspace has", async () => {
    const outside = folder("society-review-outside-");
    for (const target of [
      ".git",
      ".git/hooks",
      "./.git",
      ".omega",
      "../outside",
      "..",
      outside,
      "docs/../../x",
      "docs/../.git",
    ]) {
      const { code, out, made } = await linked({ safe: target }, { link: "safe" }, (workspace) =>
        mkdirSync(join(workspace, "docs")),
      );
      expect(made, target).toEqual([]);
      expect(code, target).toBe(1);
      expect(out, target).toContain("Not applied: link (it is a symbolic link");
    }
    const below = await linked({ "docs/up": ".." }, { link: "docs/up/.git" }, (workspace) =>
      mkdirSync(join(workspace, "docs")),
    );
    expect(below.made).toEqual([]);
    const through = await linked(
      { "docs/git": "../.git" },
      { link: "docs/git/hooks" },
      (workspace) => mkdirSync(join(workspace, "docs")),
    );
    expect(through.made).toEqual([]);
  });

  it("gets no link that leads there after several links, whoever made them", async () => {
    const chain = { a: "b", b: "c", c: ".git" };
    for (const names of [["a"], ["b"], ["a", "b"], ["a", "c"], ["a", "b", "c"]]) {
      const all = Object.entries(chain);
      const { code, made } = await linked(
        Object.fromEntries(all.filter(([name]) => !names.includes(name))),
        Object.fromEntries(all.filter(([name]) => names.includes(name))),
      );
      expect(made, names.join()).toEqual([]);
      expect(code, names.join()).toBe(1);
    }
    const longer = Object.fromEntries(
      Array.from({ length: 45 }, (_, index) => [`l${index}`, `l${index + 1}`]),
    );
    expect((await linked(longer, { link: "l0" })).made).toEqual([]);
  });

  it("gets no link that leads in a circle", async () => {
    expect((await linked({}, { a: "b", b: "a" })).made).toEqual([]);
    expect((await linked({ b: "a" }, { a: "b" })).made).toEqual([]);
    expect((await linked({}, { a: "a" })).made).toEqual([]);
    expect((await linked({ a: "a/x" }, { b: "a" })).made).toEqual([]);
  });

  it("gets no link to a name that only seems to be replaced", async () => {
    // The workspace has a link where the record says that there was nothing, so the file is held back.
    const run = forged([
      ["link", null, { kind: "symlink", target: "safe" }],
      ["safe", null, file],
    ]);
    symlinkSync(".git", join(run.workspace, "safe"));
    expect((await run.command("--accept-verified")).code).toBe(1);
    expect(readdirSync(run.workspace).sort()).toEqual([".git", ".omega", "safe"]);
    expect(readlinkSync(join(run.workspace, "safe"))).toBe(".git");
  });

  it("gets no link that a later decision would turn there", async () => {
    const run = forged([
      ["link", null, { kind: "symlink", target: "x/y" }],
      ["x", null, { kind: "symlink", target: "sub" }],
    ]);
    mkdirSync(join(run.workspace, "sub"));
    symlinkSync("../.git", join(run.workspace, "sub/y"));
    const record = join(run.workspace, ".omega/society-copies/run-1/review.json");
    const value = JSON.parse(readFileSync(record, "utf8"));
    value.entries.push({ ...value.entries[0], id: "team/b", changes: [] });
    value.paths[1].versions[0].by = ["team/b"];
    writeFileSync(record, JSON.stringify(value));
    const first = await run.decide(["a"], []);
    expect(first.outcome!.applied).toEqual(["link"]);
    const second = await run.decide(["b"], []);
    expect(second.outcome!.applied).toEqual([]);
    expect(second.outcome!.notApplied.map((failure) => failure.path)).toEqual(["x"]);
  });

  it("gets a link to something in the workspace, also through other links", async () => {
    const docs = (workspace: string): void => {
      mkdirSync(join(workspace, "docs"));
      writeFileSync(join(workspace, "docs/readme.md"), "read me");
    };
    const direct = await linked({}, { link: "docs/readme.md" }, docs);
    expect(direct).toMatchObject({ code: 0, made: ["link"] });
    expect(direct.run.read("link")).toBe("read me");
    const { run, code, made } = await linked(
      { manual: "docs", "docs/up": "../docs" },
      { link: "manual/up/readme.md", "docs/again": "../link" },
      docs,
    );
    expect({ code, made }).toEqual({ code: 0, made: ["link", "docs/again"] });
    expect(run.read("docs/again")).toBe("read me");
    const whole = await linked({}, { link: "whole/readme.md" }, (workspace) => {
      docs(workspace);
      symlinkSync(join(workspace, "docs"), join(workspace, "whole"));
    });
    expect(whole).toMatchObject({ code: 0, made: ["link"] });
    // Where letter case tells files apart, a link may lead to the same name in other case.
    if (process.platform === "linux")
      expect(await linked({}, { "docs/README.md": "readme.md" }, docs)).toMatchObject({
        code: 0,
        made: ["docs/README.md"],
      });
  });

  it("does not write where a folder of the workspace is a link by now", async () => {
    const run = forged([["tools/pre-commit", null, file]]);
    symlinkSync(".git/hooks", join(run.workspace, "tools"));
    expect((await run.command("--accept-verified")).code).toBe(1);
    expect(run.hooks()).toEqual([]);
  });
});

describe("a member that makes files with names some systems read differently", {
  timeout: 90_000,
}, () => {
  it("does not hide the others' results, and never gets these files applied", async () => {
    const odd = ["docs/a\\b.md", "pkg/git~1", "pkg/OMEGA~12/x", "sub/.GIT/config"];
    const run = await denied(
      {},
      {
        a: (directory) => writeFileSync(join(directory, "a.txt"), "A"),
        c: (directory) => {
          for (const name of [...odd, "docs/fine.md"]) {
            mkdirSync(join(directory, name, ".."), { recursive: true });
            writeFileSync(join(directory, name), "C");
          }
        },
        d: (directory) => writeFileSync(join(directory, "d.txt"), "D"),
      },
    );
    const refused = (await run.entry("c")).changes.filter((change) => change.refused !== undefined);
    expect(refused.map((change) => change.path)).toEqual(expect.arrayContaining(odd));
    // The clean members are not affected.
    expect(await run.decide(["a"], ["d"])).toMatchObject({
      code: 0,
      outcome: { applied: ["a.txt"], notApplied: [] },
    });
    const { code, outcome } = await run.decide(["c"], []);
    expect(code).toBe(1);
    expect(run.read("docs/fine.md")).toBe("C");
    expect(outcome!.notApplied.map((failure) => failure.path)).toEqual(expect.arrayContaining(odd));
    for (const name of odd) expect(run.read(name), name).toBeUndefined();
  });
});
