/** The folders a command line goes through: from which of them a relative path is checked, and what following them costs. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ShellFolders } from "./shell-line-folders.js";
import { guardShellCommand } from "./shell-line-guard.js";

let top: string;
let root: string;
const packages = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `packages/p${i + 1}`);

beforeAll(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-folders-")));
  root = path.join(top, "project");
  for (const folder of ["keys/sub", "a/b/c", "docs", ...packages(100)])
    mkdirSync(path.join(root, folder), { recursive: true });
  writeFileSync(path.join(root, "keys/k"), "test\n");
  writeFileSync(path.join(root, "k"), "test\n"); // the same name in the project
  symlinkSync(path.join(root, "a/b"), path.join(root, "link"));
  symlinkSync(path.join(root, "keys/sub"), path.join(root, "inside"));
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

/** The answer for a line that starts in the project, and how many paths were compared with the protected one. */
async function check(
  line: string,
  env: Readonly<Record<string, string>> = {},
  shell = "bash",
  signal?: AbortSignal,
): Promise<{ readonly answer: "refused" | "asked" | "clean"; readonly compared: number }> {
  let compared = 0;
  const verdict = await guardShellCommand([shell, "-c", line], {
    root,
    cwd: root,
    env: { PATH: "/usr/bin:/bin", HOME: path.join(root, "docs"), ...env },
    ...(signal !== undefined ? { signal } : {}),
    denylist: ["denied"],
    deniedProgram: (program) => program === "denied",
    protectedPathOf: async (file) => {
      compared += 1;
      return file === path.join(root, "keys/k") ? "keys/k" : undefined;
    },
  });
  return {
    answer:
      verdict.denied !== undefined || verdict.protectedPath !== undefined
        ? "refused"
        : verdict.unresolved.length > 0
          ? "asked"
          : "clean",
    compared,
  };
}

describe("the folder a part of a line runs in", () => {
  it("counts after many folders and another program", async () => {
    const folders = packages(80).map((folder) => `cd ${folder}; cd ../..`);
    const steps = packages(80).map((folder) => `cd ../${path.basename(folder)}`);
    for (const line of [
      `${folders.join("; ")}; make clean; cd docs; cd keys; cat k`,
      `cd packages/p1; ${steps.join("; ")}; cd ../..; make clean; cd docs; cd keys; cat k`,
    ])
      expect((await check(line)).answer).toBe("refused");
  });

  it.each([
    ["a subshell", "(cd keys && ls); cat k"],
    ["a substitution", "x=$(cd keys && ls); cat k"],
    ["a loop of subshells", "for d in keys a; do (cd $d && ls); done; cat k"],
  ])("ends with %s", async (_name, line) => {
    expect((await check(line)).answer).not.toBe("refused");
  });
});

const forms: Record<string, (folders: readonly string[]) => string> = {
  "a loop that goes back": (folders) =>
    `for d in ${folders.join(" ")}; do cd $d; ls; cd ../..; done; cat README.md`,
  "a loop with a list": (folders) =>
    `for d in ${folders.join(" ")}; do cd $d && npm test && cd ../..; done; cat README.md`,
  "a loop of subshells": (folders) =>
    `for d in ${folders.join(" ")}; do (cd $d && npm test); done; cat README.md`,
  "a loop with pushd": (folders) =>
    `for d in ${folders.join(" ")}; do pushd $d >/dev/null; npm test; popd >/dev/null; done; cat README.md`,
  "a loop with cd -": (folders) =>
    `for d in ${folders.join(" ")}; do cd $d; ls; cd - >/dev/null; done; cat README.md`,
  "a loop with a test": (folders) =>
    `for d in ${folders.join(" ")}; do if [ -f $d/package.json ]; then cd $d; pnpm i; cd ../..; fi; done; cat README.md`,
  "a loop that skips": (folders) =>
    `for d in ${folders.join(" ")}; do cd $d || continue; rm -rf dist; npm run build; cd ../..; done; cat README.md`,
  "a function that goes back": (folders) =>
    `up() { cd ../..; }\n${folders.map((folder) => `cd ${folder}; ls; up`).join("\n")}\ncat README.md`,
  "lines of subshells": (folders) =>
    `${folders.map((folder) => `(cd ${folder} && npm run build)`).join("\n")}\ncat README.md`,
  "lines that go back": (folders) =>
    `${folders.map((folder) => `cd ${folder} && npm run build && cd ../..`).join("\n")}\ncat README.md`,
};

describe("a file that a program may have made a folder", () => {
  it.each([
    ["the project", "./tidy; cd k; cat ../keys/k"],
    ["a subshell before", "(./tidy); cd k && cat ../keys/k"],
    ["another folder", "./tidy; cd a; cd ../k; cat ../keys/k"],
    ["a folder beside it", "./tidy; cd k; cd ../keys; cat k"],
  ])("is entered: %s", async (_name, line) => {
    expect((await check(line)).answer).toBe("refused");
  });

  it("needs no question", async () => {
    const line = "for f in *; do cd $f; git pull; cd ..; done; cat README.md";
    expect((await check(line)).answer).toBe("clean");
  });
});

describe("a folder that a program may have removed", () => {
  const start = "tidy packages; cd keys; cd ../packages";
  it.each([
    ["cd", (names: string[]) => `${start}; ${names.map((d) => `cd ${d} && cd ..`).join("; ")}`],
    [
      "a loop",
      (names: string[]) => `${start}; for d in ${names.join(" ")}; do cd $d && cd ..; done`,
    ],
    [
      "pushd",
      (names: string[]) =>
        `tidy packages; pushd keys; pushd ../packages; ${names.map((d) => `pushd ${root}/packages/${d} && popd`).join("; ")}`,
    ],
  ])(
    "is not forgotten after many others: %s",
    async (_name, form) => {
      for (const count of [3, 60, 70, 100]) {
        const names = Array.from({ length: count }, (_, i) => `p${i + 1}`);
        expect((await check(`${form(names)}; cat k`)).answer, `${count}`).toBe("refused");
        expect((await check(`${form(names)}; cat README.md`)).answer, `${count}`).toBe("clean");
      }
    },
    60_000,
  );
});

describe("a line through many folders", () => {
  it.each(Object.entries(forms))("needs no question: %s", async (_name, form) => {
    for (const count of [3, 8, 12, 20, 100])
      expect((await check(form(packages(count)))).answer).toBe("clean");
  });

  it.each(Object.entries(forms))("costs in proportion: %s", async (_name, form) => {
    const [some, many] = [await check(form(packages(25))), await check(form(packages(100)))];
    expect(many.compared).toBeLessThan(16 * some.compared + 200);
    expect(many.compared).toBeLessThan(60_000);
  });

  it.each(Object.entries(forms))(
    "needs no question after another program: %s",
    async (_name, form) => {
      for (const count of [3, 20, 100])
        expect((await check(`npm ci; ${form(packages(count))}`)).answer).toBe("clean");
    },
  );

  it.each<[string, (folders: readonly string[]) => string]>([
    ["mkdir", (folders) => `mkdir -p ${folders.join(" ")}`],
    ["mkdir for a folder in each", (folders) => `mkdir -p ${folders.join("/dist ")}/dist`],
    ["rm", () => "rm -rf packages/*/dist"],
    ["cp", (folders) => `cp docs/x ${folders[0]}/`],
    ["cp to all", (folders) => folders.map((folder) => `cp -r docs ${folder}`).join("; ")],
    ["chmod", () => "chmod -R u+w packages"],
    ["ln", () => "ln -sfn packages latest"],
    ["tar", () => "tar xf all.tar"],
    ["git", () => "git clean -fdx && git pull"],
  ])("needs no question after %s", async (_name, prepare) => {
    for (const form of ["a loop that goes back", "a loop with a list", "a loop with pushd"])
      for (const count of [3, 8, 20, 100]) {
        const folders = packages(count);
        const { answer, compared } = await check(`${prepare(folders)}; ${forms[form]!(folders)}`);
        expect([form, count, answer]).toEqual([form, count, "clean"]);
        expect(compared).toBeLessThan(60_000);
      }
  });

  it.each([
    ["a build and a test", "make clean; cd packages/p1; npm test"],
    [
      "a build, a test and back",
      "npm run build; cd packages/p1; npm test; cd ../..; cat README.md",
    ],
    ["a new folder", "npm run build; cd dist; cat index.js; cd ..; cat README.md"],
    ["two packages", "make; cd packages/p1 && make && cd ../p2 && make; cat ../../README.md"],
    ["a script and a folder", "./scripts/setup.sh; cd docs; ls; cat guide.md"],
  ])("needs no question: %s", async (_name, line) => {
    expect((await check(line)).answer).toBe("clean");
  });

  it.each([
    "for d in */; do cd $d; done",
    "for d in *; do cd $d; cd ..; done",
    'for d in */; do cd "$d" || continue; git status; cd -; done',
    'for d in *; do cd "$d" && git status && cd ..; done',
    'for d in */; do cd "$d"; git pull; cd ..; done',
    'for d in *; do cd "$d"; git pull; cd ..; done',
    'for d in */; do cd "$d" && git pull && cd ..; done',
    'for d in */; do pushd "$d"; git pull; popd; done',
    'for d in */; do (cd "$d" && git pull); done',
    'for d in ./*/; do cd "$d" || continue; git pull; cd -; done',
    'for d in a b keys; do cd "$d"; git pull; cd ..; done',
  ])("needs no question: every folder in turn, %s", async (line) => {
    expect((await check(line)).answer).toBe("clean");
  });

  it("asks about a protected file in one of the folders of a loop", async () => {
    for (const line of [
      'for d in */; do cd "$d"; cat k; cd ..; done',
      'for d in */; do cd "$d"; done; cat k',
      'for d in *; do cd "$d" && cat k; cd ..; done',
    ])
      expect((await check(line)).answer, line).not.toBe("clean");
  });

  it.each([
    ["called twice", "build() { mkdir -p build; cd build; cmake ..; make; cd -; }; build; build"],
    ["with pushd", "build() { mkdir -p build; pushd build; cmake ..; popd; }; build; build"],
    ["with a list", "build() { mkdir -p build && cd build && make && cd -; }; build && build"],
    ["that copies", "build() { cp -r docs out; cd out; make; cd -; }; build; build; build"],
    ["called often", `build() { mkdir -p b; cd b; make; cd -; }; ${"build; ".repeat(60)}`],
  ])("needs no question: a function %s", async (_name, line) => {
    expect((await check(`${line}; cat README.md`)).answer).toBe("clean");
  });

  it.each([
    ["until it succeeds", "until make; do mkdir -p tmp; cd tmp; ls; cd -; done"],
    ["left at once", "while true; do mkdir -p out; cd out; ls; break; done"],
    [
      "with a long body",
      `while true; do mkdir -p out; cd out; ${"ls; ".repeat(20)}cd -; sleep 1; done`,
    ],
  ])("needs no question: a loop %s", async (_name, line) => {
    expect((await check(`${line}; cat README.md`)).answer).toBe("clean");
  });

  it.each([
    ["back by cd -", "cd keys; cd docs; cd -; cat k"],
    ["back twice", "cd keys; cd ..; cd -; cat k"],
    ["back after a cd that may fail", "cd keys; cd none; cd ../a; cd -; cat k"],
    ["back from a list that may stop", "cd keys; false && cd ../a; cd -; cd -; cat k"],
    ["back after another part", "cd keys; cd ../a; if make; then cd ..; fi; cd -; cat k"],
    ["back by popd", "pushd keys; pushd ../a; popd; cat k"],
    ["back by popd after a cd", "cd keys; pushd ../a; cd b; popd; cat k"],
    ["back by popd in a function", "p() { popd; }; pushd keys; pushd ../a; p; cat k"],
    ["a folder that may not be made", "cd keys; false && mkdir n; cd n; cat k"],
    ["a folder made in a part that may not run", "cd keys; if make; then mkdir n; fi; cd n; cat k"],
    ["a folder made and removed", "cd keys; mkdir n; rmdir n; cd n; cat k"],
    ["a folder nobody may enter", "cd keys; mkdir -m 0 n; cd n; cat k"],
    ["a folder whose name a file has", "touch f; cd keys; mkdir k; cd k; cat k"],
  ])("knows where the shell is: %s", async (_name, line) => {
    expect((await check(line)).answer).not.toBe("clean");
  });

  it.each<[string, (names: readonly string[]) => string]>([
    [
      "cd ..",
      (names) => `for d in ${names.join(" ")}; do mkdir -p $d; cd $d; npm init -y; cd ..; done`,
    ],
    [
      "cd -",
      (names) => `for d in ${names.join(" ")}; do mkdir -p $d; cd $d; npm init -y; cd -; done`,
    ],
    [
      "cd - in a list",
      (names) => names.map((d) => `mkdir -p ${d} && cd ${d} && make && cd -`).join("\n"),
    ],
    ["popd", (names) => `for d in ${names.join(" ")}; do mkdir $d; pushd $d; git init; popd; done`],
    [
      "popd twice",
      (names) =>
        `for d in ${names.join(" ")}; do mkdir -p $d/s; pushd $d; pushd s; ls; popd; popd; done`,
    ],
    [
      "the next folder",
      (names) => `mkdir -p ${names.join(" ")}; cd ${names.join("; ls; cd ../")}; cd ..`,
    ],
  ])("needs no question: many new folders, back by %s", async (_name, form) => {
    for (const count of [3, 12, 40, 100]) {
      const line = form(Array.from({ length: count }, (_, i) => `n${i}`));
      expect((await check(`${line}; cat README.md`)).answer, `${count}`).toBe("clean");
    }
  });

  it("needs no question: a loop over many files", async () => {
    const files = Array.from({ length: 2_000 }, (_, i) => `src/part${i % 97}/file${i}.ts`).join(
      " ",
    );
    const loop = `for f in ${files}; do test -f "$f" && cp "$f" "$f.bak" && sed -i 's/a/b/' "$f"; done; cat README.md`;
    expect((await check(loop)).answer).toBe("clean");
    expect((await check(`cd packages; ${loop}`)).answer).not.toBe("refused");
  });

  it("asks when there are more folders than are followed", async () => {
    const made = Array.from({ length: 40 }, (_, i) => `new${i}`);
    const { answer, compared } = await check(
      `for d in ${made.join(" ")}; do for e in ${made.join(" ")}; do tar xf $d.tar; cd $d; cd $e; done; done; cat README.md`,
    );
    expect(answer).toBe("asked");
    expect(compared).toBeLessThan(300_000);
  });
});

describe("while a line is checked", () => {
  it("the program can do other things", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 10));
    let turns = 0;
    let checking = true;
    const turn = (): void => {
      turns += 1;
      if (checking) setImmediate(turn);
    };
    setImmediate(turn);
    try {
      const names = Array.from({ length: 200 }, (_, i) => `name${i}`).join(" ");
      expect((await check(`for n in ${names}; do one $n; two $n; done`)).answer).toBe("clean");
    } finally {
      checking = false;
      clock.mockRestore();
    }
    expect(turns).toBeGreaterThan(50);
  });

  it("the check ends with its turn, and then the line counts as not checked", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 10));
    const names = Array.from({ length: 1_000 }, (_, i) => `name${i}`).join(" ");
    const line = `for n in ${names}; do cat $n; done`;
    try {
      const whole = await check(line);
      const turn = new AbortController();
      setImmediate(() => turn.abort());
      const ended = await check(line, {}, "bash", turn.signal);
      expect([whole.answer, ended.answer]).toEqual(["clean", "asked"]);
      expect(ended.compared).toBeLessThan(whole.compared / 10);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("a function that a line defines many times", () => {
  it("is followed as far as the limit of the line", async () => {
    const part = "f(){ cd a;};f;";
    expect((await check(part.repeat(40))).answer).toBe("clean");
    expect((await check(`${part.repeat(1_500)}cat b/c`)).answer).toBe("asked");
    expect((await check(`${part.repeat(1_500)}cat a/../keys/k`)).answer).not.toBe("clean");
    expect((await check(`${part.repeat(1_500)}denied x`)).answer).toBe("refused");
    expect((await check(`${"f(){ ls;};f;".repeat(300)}denied x`)).answer).toBe("refused");
  }, 30_000);

  it("counts for more the more folders the line may stand in", async () => {
    let folders = 0;
    const follow = ShellFolders.prototype.call;
    const calls = vi.spyOn(ShellFolders.prototype, "call").mockImplementation(function (
      this: ShellFolders,
      ...given
    ) {
      folders += this.places;
      return follow.apply(this, given);
    });
    try {
      const into = packages(60).map((name, i) => `ls x${i} && cd ${path.join(root, name)}; `);
      await check(`${into.join("")}${"f(){ :; }; f;".repeat(700)}denied x`);
      expect(folders).toBeGreaterThan(100_000);
      expect(folders).toBeLessThan(5_000_000);
    } finally {
      calls.mockRestore();
    }
  }, 30_000);
});
