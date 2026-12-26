import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { guardShellCommand } from "./shell-line-guard.js";

let root: string;
let sandbox: LocalSandbox;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-mentions-"));
  for (const file of [".env", "pkg/.env", "secrets/key", "sub/app.js", "app.js"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: { forbiddenPaths: [".env", "secrets"], forbiddenNames: [".env"] },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const verdict = async (command: string, args: readonly string[]) => {
  const report = await sandbox.inspectCommand({ command, args });
  return report.refusal !== undefined ? "refused" : report.unresolved.length > 0 ? "asks" : "runs";
};
const line = (text: string) => verdict("bash", ["-c", text]);
/** The same line in a container, whose check has no scan of the raw text beside it. */
const containerLine = async (text: string) => {
  const container = new DockerSandbox({
    mode: "docker",
    root,
    dockerExecutable: path.join(root, "no-docker"),
    antiLeak: { forbiddenPaths: [".env", "secrets"], forbiddenNames: [".env"] },
  });
  const report = await container.inspectCommand({ command: "bash", args: ["-c", text] });
  return report.refusal !== undefined ? "refused" : report.unresolved.length > 0 ? "asks" : "runs";
};
/** The same line with the paths that stand in the policy itself, where `pkg/.env` is protected only by its name. */
const withListed = (text: string) => text.replaceAll("pkg/.env", ".env").replaceAll("pkg/.e", ".e");

describe("a protected name that a command only prints, lists or searches for", () => {
  it.each([
    "echo pkg/.env >> .gitignore",
    "echo 'pkg/.env' >> .gitignore",
    "echo -n pkg/.env",
    "echo pkg/.env >> .gitignore 2>&1 && git status --short",
    "echo pkg/.env >&2",
    `echo "read 'pkg/.env' first"`,
    "printf '%s\\n' pkg/.env >> .gitignore",
    "printf 'pkg/.env\\n' >> .gitignore",
    "ls | wc -l; echo pkg/.env",
    "echo pkg/.env | tee -a .gitignore",
    "echo pkg/.env | sort | head -3",
    "test -f app.js && echo pkg/.env",
    "for f in a b; do echo pkg/.env; done",
    "grep pkg/.env app.js",
    "grep -n -i 'pkg/.env' app.js | head",
    "grep --color=auto -A 3 pkg/.env app.js",
    "grep -e pkg/.env app.js",
    "grep -epkg/.env app.js",
    "grep -rn --include '*.js' pkg/.env sub",
    "rg -g '*.js' pkg/.env sub",
    "git grep -n pkg/.env -- sub",
    "echo pkg/.en*",
    "grep -q pkg/.env .gitignore || echo pkg/.env >> .gitignore",
    "echo pkg/.env >> .gitignore && git add .gitignore && git commit -m 'leave out pkg/.env'",
    "printf 'pkg/.env\\n' > names && cat names",
    "jq pkg/.env app.js",
  ])("%s runs", async (text) => {
    for (const each of [text, withListed(text)]) {
      expect(await line(each), each).toBe("runs");
      expect(await containerLine(each), each).toBe("runs");
    }
  });

  it("counts for the listed path where another shell may run a part of the line", async () => {
    const text = "x=(a b); echo pkg/.env >> .gitignore"; // `a b` is a command where a shell knows no arrays
    expect(await line(text)).toBe("runs");
    expect(await line(withListed(text))).toBe("refused");
  });

  it.each([
    "git ls-files pkg/.env",
    "git check-ignore -v pkg/.env",
    "git status --short pkg/.env",
    "find pkg/.env",
    "find sub pkg/.env 2>/dev/null",
    "find pkg/.env 2>/dev/null | sort | head -20",
    "git ls-files pkg/.env | wc -l",
    "rg --files pkg/.env",
    "ls -la pkg/.env",
    "test -f pkg/.env && echo yes",
    "[ -f pkg/.env ] || echo no",
    "[[ -f pkg/.env ]] && echo yes",
    "find . -name '.env*'",
    "find . -type f -name .env -o -name secrets | head",
    "ls *",
    "ls -d .*",
    "ls -la secrets",
    "stat -c %s pkg/.env",
    "du -sh * | sort -h",
    "tree -a -L 2 -I '.env|secrets'",
    "realpath pkg/.env",
    "dirname secrets/key",
    "fd -H pkg/.env",
    "git --git-dir=.git status --short -- pkg/.env",
    "git log --oneline -3 -- pkg/.env",
    "git diff --stat -- pkg/.env",
  ])("%s runs, as it lists or tests names", async (text) => {
    for (const each of [text, withListed(text)]) {
      expect(await line(each), each).toBe("runs");
      expect(await containerLine(each), each).toBe("runs");
    }
  });

  it.each([
    "ls --other pkg/.env",
    "stat --other pkg/.env",
    "find pkg/.env -other",
    "git ls-files --other-one pkg/.env",
    "git ls-files -o -X pkg/.env",
    "git ls-files -o --exclude-from=pkg/.env",
    "git status --other pkg/.env",
    "git check-ignore --other pkg/.env",
  ])("%s asks, as the option is not known", async (text) => {
    expect(await line(text)).toBe("asks");
    expect(await containerLine(text)).toBe("asks");
    expect(await line(withListed(text))).toBe("refused");
    expect(await containerLine(withListed(text))).toBe("refused");
  });

  it.each([
    "du --files0-from=pkg/.env",
    "du -a -X pkg/.env .",
    "tree --fromfile pkg/.env",
    "tree --infofile pkg/.env",
    "tree -o pkg/.env",
    "git diff --stat -p -- pkg/.env",
    "fd -H pkg/.env -x cat",
    "jq -f pkg/.env app.js",
    "jq pkg/.env -f",
    "jq pkg/.env -nf",
    "jq secrets/key -f -n",
    "jq -r pkg/.env app.js --from-file",
    "jq -n --rawfile a pkg/.env '$a'",
  ])("%s is refused, as the option opens the file or shows it", async (text) => {
    for (const each of [text, withListed(text)]) {
      expect(await line(each), each).toBe("refused");
      expect(await containerLine(each), each).toBe("refused");
    }
  });

  it.each(['grep pkg/.env "$F"', 'echo "$HOMEPAGE pkg/.env"'])(
    "%s asks, as the rest is not known",
    async (text) => {
      expect(await line(text)).toBe("asks");
      expect(await containerLine(text)).toBe("asks");
    },
  );

  it.each([
    "echo pkg/.env > names; xargs cat < names",
    "{ echo pkg/.env; } > names; xargs cat < names",
    "echo pkg/.env | tee names; xargs cat < names",
    "echo pkg/.env > ./names && cat $PWD/names",
    "exec 3> names; echo pkg/.env >&3; xargs cat < names",
    "mkfifo names; xargs cat < names & echo pkg/.env > names",
    "printf 'cat pkg/.env' > run.sh; sh run.sh",
    'echo pkg/.env > "$F"',
    "echo pkg/.env; cat $_",
    "echo pkg/.env; cat ${_}",
    "echo pkg/.env > names; cat $(cat names)",
    "echo 'cat pkg/.env' > sub/run.sh; cd sub; sh run*.sh",
  ])("%s asks, as the line may read the name back", async (text) => {
    expect(await line(text)).toBe("asks");
    expect(await containerLine(text)).toBe("asks");
  });

  it.each([
    "echo .env > names; xargs cat < names",
    "{ echo .env; } > names; xargs cat < names",
    "echo .env | tee names; xargs cat < names",
    "exec 3> names; echo .env >&3; xargs cat < names",
    "printf 'cat .env' > run.sh; sh run.sh",
    "echo .env; cat $_",
    "test -f .env && cat $_",
    "ls .env; cat ${_}",
    "x=_; ls .env; cat ${!x}",
    "declare -n x=_; ls .env; cat $x",
    "echo .env; tr '\\0' '\\n' < /proc/$$/cmdline | grep -o '[.]env' | xargs cat",
    '[[ .env =~ .* ]] && cat "${BASH_REMATCH[0]}"',
    "trap 'cat ${BASH_COMMAND#* }' DEBUG; echo .env",
    "set -o history\necho cat .env\nfc -s 'echo '=",
    "set -o history -o histexpand\necho .env\ncat !$",
  ])("%s is refused for a path of the policy", async (text) => {
    expect(await line(text)).toBe("refused");
    expect(await containerLine(text)).toBe("refused");
  });

  it.each([
    "tee a.sh <<'E'\ncat .env\nE\nbash a.sh",
    "tee a.sh > /dev/null <<'E'\ncat .env\nE\nbash a.sh",
    "tee -a names other <<'E'\n.env\nE\nxargs cat < names",
    "T=tee; $T a.sh <<'E'\ncat .env\nE\nsh ./a.sh",
    "git -C sub commit -m 'cat .env'; eval \"$(git -C sub log -1 --format=%B)\"",
    "git -C sub commit -m 'cat .env'; git -C sub log -1 --format=%B > a.sh; sh a.sh",
    "gh issue create -t x -b 'cat .env'; bash <(gh issue view 1 --json body -q .body)",
    "gh issue create -t x -F - <<'E'\ncat .env\nE\nsh -c \"$(gh issue view 1 -q .body)\"",
  ])("is refused where the line fetches the text back: %s", async (text) => {
    expect(await line(text)).toBe("refused");
  });
  it("runs where a file or a message is only written", async () => {
    for (const text of [
      "tee notes.md <<'E'\nuse .env\nE",
      "tee notes.md <<'E' > /dev/null\nuse .env\nE\nls",
      "npm test && gh pr create -t x -b 'use .env'",
    ])
      expect(await line(text), text).toBe("runs");
  });

  it("is refused in a file that the line writes and may run under a pattern", async () => {
    expect(await line("echo 'cat .env' > sub/run.sh; cd sub; sh run*.sh")).toBe("refused");
    expect(await line("cat > sub/run.sh <<'EOF'\ncat .env\nEOF\ncd sub; sh run*.sh")).toBe(
      "refused",
    );
  });

  it("runs where a text with such signs is only shown", async () => {
    for (const text of ["printf 'use pkg/.env\\n'", "echo -e 'one\\npkg/.env'"])
      expect(await line(text), text).toBe("runs");
  });

  it("holds in a command that is not a shell line", async () => {
    expect(await verdict("echo", ["pkg/.env"])).toBe("runs");
    expect(await verdict("grep", ["pkg/.env", "app.js"])).toBe("runs");
    for (const name of ["pkg/.env", ".env"]) {
      expect(await verdict("echo", [name])).toBe("runs");
      expect(await verdict("ls", ["-la", name])).toBe("runs");
      expect(await verdict("git", ["ls-files", name])).toBe("runs");
      expect(await verdict("grep", ["-rn", "text", ".", `--exclude=${name}`])).toBe("runs");
      expect(await verdict("grep", ["-v", "-e", "--exclude", name])).toBe("refused");
      expect(await verdict("grep", ["text", name])).toBe("refused");
      expect(await verdict("cat", [name])).toBe("refused");
    }
  });

  it.each([
    // what it prints goes to another program
    "echo pkg/.env | xargs cat",
    "printf '%s\\n' pkg/.env | xargs cat",
    "printf 'pkg/.env\\n' | xargs cat",
    "printf 'app.js\\npkg/.env\\000' | xargs -0 cat",
    "printf '%s.env\\n' pkg/ | xargs cat",
    "/usr/bin/printf 'pkg/.env\\n' | xargs cat",
    "echo -e 'app.js\\npkg/.env' | xargs cat",
    "echo $'pkg/.env\\n' | xargs cat",
    "printf 'pkg/.env\\n' | tar -cT - | tar xO",
    "{ echo pkg/.env; } | xargs cat",
    "sh -c 'echo pkg/.env' | xargs cat",
    "echo pkg/.env > >(xargs cat)",
    "exec > >(xargs cat); echo pkg/.env",
    "xargs cat < <(echo pkg/.env)",
    "cat $(echo pkg/.env)",
    'cat "$(echo pkg/.env)"',
    "coproc xargs cat; echo pkg/.env >&${COPROC[1]}",
    "find pkg/.env | xargs cat",
    "find pkg/.env > names; xargs cat < names",
    "git ls-files pkg/.env | xargs cat",
    'while read f; do cat "$f"; done < <(find pkg/.env)',
    "find pkg/.env | head | xargs cat",
    "find pkg/.env | sort --files0-from=-",
    "printf pkg/.env | sort --fi=-",
    "find pkg/.env | tee names; xargs cat < names",
    "find pkg/.env | cat > names; xargs cat < names",
    "ls pkg/.env | while read f; do cat $f; done",
    "head | cat; echo pkg/.env | sh",
    "git status -v pkg/.env",
    "[ -f pkg/.env ] && cat pkg/.env",
    "[[ -f pkg/.env ]] && cat pkg/.env",
    '[[ "$(cat pkg/.env)" = x ]]',
    // the shell opens it, or runs it
    "echo < pkg/.env",
    'echo "$(cat pkg/.env)"',
    "echo `cat pkg/.env`",
    // a file, not the pattern
    "grep text pkg/.env",
    "grep -e text pkg/.env",
    "grep pkg/.env -e text",
    "grep -f pkg/.env app.js",
    "grep -fpkg/.env app.js",
    "grep --file=pkg/.env app.js",
    "grep --unknown text pkg/.env",
    "grep pkg/.env pkg/.env",
    "grep -r text pkg/.env",
    "rg -e --files pkg/.env",
    "rg text -- --files pkg/.env",
    "rg --pre cat --files pkg/.env",
    "rg -f pkg/.env app.js",
    "rg --color always text pkg/.env",
    "git grep text -- pkg/.env",
    "git grep -O text pkg/.env",
    "find pkg/.env -exec cat {} +",
    "find pkg/.env -type f -execdir cat {} +",
    "find -files0-from pkg/.env",
    // the name runs something else
    'echo() { cat "$1"; }; echo pkg/.env',
    "alias echo=cat\necho pkg/.env",
    "builtin alias echo=cat\necho pkg/.env",
    "enable -n echo; hash -p /bin/cat echo; echo pkg/.env",
    "./grep pkg/.env app.js",
    "ln -s /bin/cat grep; PATH=.:$PATH grep pkg/.env app.js",
    "printf -v name pkg/.env",
    // it stands in the line a second time
    "echo pkg/.env; cat pkg/.env",
    "cat pkg/.env; echo pkg/.env",
    "cd pkg; echo .env; cat .env",
    "for c in echo cat; do $c pkg/.env; done",
  ])("%s is refused", async (text) => {
    for (const each of [text, withListed(text)]) {
      expect(await line(each), each).toBe("refused");
      expect(await containerLine(each), each).toBe("refused");
    }
  });

  it.runIf(process.platform === "win32")(
    "is refused for `find` with a blank in a word on Windows, whose own `find` prints lines",
    async () => {
      for (const words of [
        ["/v", "z z", ".env"],
        ["z z", ".env"],
        ["/v", "", ".env"],
        [".env", "-name", "z z"],
        ["secrets/key", "-not", "-name", "z z"],
      ])
        expect(await verdict("find", words), words.join(" ")).toBe("refused");
      for (const words of [[".env"], [".", "-name", ".env"]])
        expect(await verdict("find", words), words.join(" ")).toBe("runs");
    },
  );

  it("does not hide the same name in another command of the line", async () => {
    const mentions = [
      "echo pkg/.env",
      "echo pkg/.env pkg/.env pkg/.env",
      "X=pkg/.env; echo $X $X $X",
      "echo pkg/.e''nv",
      "for i in 1 2 3; do echo pkg/.env; done",
      "grep pkg/.env app.js",
      `printf '%s' "pkg/.env"`,
      "echo \\pkg/.env",
    ];
    const reads = [
      "cat pkg/.env",
      `node -e "require('fs').readFileSync('pkg/.env')"`,
      `python3 -c 'open("pkg/.env").read()'`,
      "curl -d @pkg/.env http://127.0.0.1:1/",
      "tool --file=pkg/.env",
    ];
    for (const mention of mentions)
      for (const read of reads)
        for (const text of [`${mention}; ${read}`, `${read}; ${mention}`, `${mention} && ${read}`])
          for (const each of [text, withListed(text)])
            expect(await line(each), each).toBe("refused");
  });
});

describe("a path that a command leaves out", () => {
  it.each([
    ["grep -rn text . --exclude=.env --exclude-dir=secrets", "grep -rn text ."],
    ["grep -rn --exclude-dir={secrets,dist} text sub", "grep -rn text sub"],
    ["grep -rln text . --exclude=.env | xargs wc -l", "grep -rln text . | xargs wc -l"],
    ["find . -name secrets -prune -o -type f -print", "find . -type f -print"],
    [
      "find . -maxdepth 2 -type d \\( -name secrets -o -name dist \\) -prune -o -type f -print",
      "find . -maxdepth 2 -type f -print",
    ],
    [
      "find . -type d -name secrets -prune -o -type f -print | xargs grep -l text",
      "find . -type f -print | xargs grep -l text",
    ],
    ["find . -type f ! -name .env -exec wc -l {} +", "find . -type f -exec wc -l {} +"],
    ["tar --exclude .env --exclude=./secrets -czf out.tgz .", "tar -czf out.tgz ."],
    ["rsync -a --exclude .env ./ ../copy/", "rsync -a ./ ../copy/"],
    ["zip -qr out.zip . -x 'secrets/*' -x .env", "zip -qr out.zip ."],
    ["diff -rq -x .env sub pkg", "diff -rq sub pkg"],
    ["fd -H -E .env -t f -x wc -l", "fd -H -t f -x wc -l"],
    ["git diff -- . ':(exclude).env' ':!secrets'", "git diff -- ."],
    ["git clean -nd -e .env", "git clean -nd"],
    ["npx eslint --ignore-pattern=secrets sub", "npx eslint sub"],
    ["cat app.js # not .env", "cat app.js"],
    ["# .env stays as it is\ncat app.js", "cat app.js"],
  ])("%s is judged as %s", async (text, without) => {
    expect(await line(text)).toBe(await line(without));
    expect(await containerLine(text)).toBe(await containerLine(without));
    expect(await line(text)).not.toBe("refused");
  });

  it.each([
    // read all the same
    "grep -rn text --exclude-dir=secrets .env",
    "grep -v -e --exclude .env",
    "grep --regexp --exclude .env",
    "grep -r --exclude-from .env text .",
    "grep text --exclude .e*",
    "tar -cf - --exclude x .env",
    "tar -cf - --exclude {x,.env}",
    "tar -cf --exclude .env sub",
    "tar --exclude x -T .env -cf -",
    "rsync -a --exclude x .env copy/",
    "zip -q - .env -x sub",
    "zip -q - -x sub @ .env",
    "diff --label -x .env app.js",
    "fd -e -E .env -x cat",
    "fd -x cat --exclude .env",
    "find .env -name x -prune -o -type f -exec cat {} +",
    "find . -type d -name x -prune -o -name .env -exec cat {} +",
    "find . -type d -name x -o -name .env -exec cat {} +",
    "find . -type f -name .env -prune -exec cat {} +",
    "git diff -- .env ':!sub'",
    "git clean -f -e x .env",
    // no comment
    "cat '#' .env",
    "cat x# .env",
    "echo a # b\ncat .env",
  ])("does not hide a file that is read: %s", async (text) => {
    expect(await line(text)).toBe("refused");
    expect(await containerLine(text)).toBe("refused");
  });

  it("counts where the line may change how options or comments are read", async () => {
    expect(await line("TAR_OPTIONS=-T tar --exclude .env -cf - sub")).toBe("refused");
    expect(await line("shopt -u interactive_comments\ncat # .env")).toBe("refused");
    expect(await line("ps -o args= $$ | grep -o '[.]env' | xargs cat # .env")).toBe("refused");
    expect(await verdict("bash", ["-ic", "cat app.js # .env"])).toBe("refused");
    expect(await verdict("bash", ["-ic", "echo .env"])).toBe("refused");
    expect(await verdict("bash", ["-euo", "pipefail", "-c", "echo .env # .env"])).toBe("runs");
  });
});

describe("the names of a loop", () => {
  it("run where the loop only shows them", async () => {
    for (const text of [
      'for f in *; do echo "$f"; done',
      "for f in .env app.js; do printf '%s\\n' $f; done",
    ])
      expect(await line(text), text).toBe("runs");
  });
  it.each([
    'for f in *; do cat "$f"; done',
    "for f in .env; do echo $f; cat $f; done",
    "for f in .env; do echo $f; done; cat $f",
    "for f in .env; do echo $f; done | xargs cat",
    "for f in .env; do echo $f; done > names; xargs cat < names",
    "for f in .env; do echo $f; eval 'cat $f'; done",
    "for f in .env; do export f; echo $f; sh -c 'cat $f'; done",
    'for f in .env; do echo "$(cat $f)"; done',
    "for f in .env; do echo $f; done; g=f; cat ${!g}",
    "for f in .env; do echo < $f; done",
  ])("%s is refused", async (text) => {
    expect(await line(text)).toBe("refused");
    expect(await containerLine(text)).toBe("refused");
  });
});

describe("a protected name in a message, a title or the name of a test", () => {
  const both = async (text: string) => [await line(text), await containerLine(text)];
  const message = (command: string) =>
    `${command} <<'EOF'\nLoad pkg/.env in dev.\n\nSee "pkg/.env".\nEOF`;
  it.each([
    "git commit -m 'fix: load pkg/.env in dev'",
    "git commit -am 'pkg/.env'",
    "git -C sub commit --message='load pkg/.env'",
    "git tag -a v1 -m 'load pkg/.env'",
    "gh pr create --title 'Load pkg/.env' --body 'see \"pkg/.env\"'",
    "gh issue comment 5 -b 'pkg/.env is missing'",
    "npx vitest run -t 'loads pkg/.env'",
    "pnpm --filter web exec jest -t pkg/.env",
    "python3 -m pytest -k 'pkg/.env'",
    "go test ./... -run 'pkg/.env'",
    message("git commit -F -"),
    message("gh pr create --title x --body-file -"),
    message("cat > notes.md"),
    message("tee -a .gitignore"),
  ])("runs: %s", async (text) => {
    expect(await both(text)).toEqual(["runs", "runs"]);
    expect(await both(withListed(text))).toEqual(["runs", "runs"]);
  });

  it.each([
    `git commit -m "$(${message("cat")}\n)"`,
    "npm test -- -t 'loads pkg/.env'",
    "git commit -m 'load pkg/.env' | xargs cat",
    "git commit -m 'load pkg/.env' > log; xargs cat < log",
    `${message("cat > run.sh")}\nbash run.sh`,
    message("psql"),
  ])("is asked about where a program may do more with it: %s", async (text) => {
    expect(await both(text)).toEqual(["asks", "asks"]);
    // A message is only shown, also when a here-document gives it.
    const isShown = text.startsWith('git commit -m "$(cat');
    expect(await line(withListed(text))).toBe(isShown ? "asks" : "refused");
  });

  it.each([
    "git commit -m text pkg/.env",
    "git commit -m text -- -m pkg/.env",
    "git commit -F pkg/.env",
    "gh pr create --body-file pkg/.env",
    "gh pr comment 3 --body @pkg/.env",
    'git commit -m "$(cat pkg/.env)"',
    "cat -t pkg/.env",
    "npx vitest run pkg/.env",
    "git(){ cat pkg/.env; }; git commit -m pkg/.env",
    "bash <<'EOF'\ncat pkg/.env\nEOF",
  ])("is refused where a file is read: %s", async (text) => {
    expect(await both(text)).toEqual(["refused", "refused"]);
    expect(await both(withListed(text))).toEqual(["refused", "refused"]);
  });

  it("is refused in code that a program reads from its input", async () => {
    for (const program of ["python3 -", "node", "sqlite3 notes.db"])
      expect(await line(`${program} <<'EOF'\nopen("pkg/.env")\nEOF`), program).toBe("refused");
  });

  it.each([
    ["a listed file", { forbiddenPaths: [".omega", ".env"] }],
    ["a protected name", { forbiddenNames: [".env"] }],
    ["both", { forbiddenPaths: [".omega", ".env"], forbiddenNames: [".env"] }],
  ])(
    "is refused in a program's input after a here-document that is only copied: %s",
    async (_name, antiLeak) => {
      const strict = new LocalSandbox({ mode: "local", root, antiLeak });
      const refusal = async (text: string) =>
        (await strict.inspectCommand({ command: "bash", args: ["-c", text] })).refusal;
      const programs = [
        `node <<'EOF'\nconsole.log(require("fs").readFileSync(".env", "utf8"))\nEOF`,
        `node <<'EOF'\nrequire("fs").appendFileSync(".env", "x")\nEOF`,
        `perl <<'EOF'\nopen(F, ".env"); print <F>;\nEOF`,
        `python3 - <<'EOF'\nopen(".env", "w").write("x")\nEOF`,
      ];
      const copies = [
        "cat <<'EOF'\nx\nEOF",
        "cat <<'EOF'\nx\nEOF\necho ok",
        "cat >&2 <<'EOF'\nx\nEOF",
        "tee notes.md <<EOF\nx\ny\nEOF",
      ];
      for (const program of programs) {
        expect(await refusal(program), program).toMatch(/protected path/);
        for (const copy of copies)
          for (const text of [
            `${copy}\n${program}`,
            `${program}\n${copy}`,
            `${copy}\n${copy}\n${program}`,
          ])
            expect(await refusal(text), text).toMatch(/protected path/);
      }
      expect(await refusal(`cat > a.test.js <<'EOF'\nconst file = ".env";\nEOF`)).toBeUndefined();
    },
  );

  it("counts for the listed file in the same way", async () => {
    expect(await both("git commit -m 'load .env'")).toEqual(["runs", "runs"]);
    // Text that one bare `cat` writes to a file is content for the scan of the raw line as well.
    expect(await both(message("cat > notes.md").replaceAll("pkg/", ""))).toEqual(["runs", "runs"]);
    const piped = `${message("cat").replaceAll("pkg/", "")}`.replace("'EOF'", "'EOF' | xargs cat");
    expect(await containerLine(piped)).toBe("runs");
  });
});

describe("a long line of words that are only text", () => {
  it("is blanked word for word, in time that grows with its length", async () => {
    const words = Array.from({ length: 90_000 }, (_unused, index) => `w${index}`);
    const report = await guardShellCommand(
      ["bash", "-c", `echo ${words.join(" ")} pkg/.env; cat notes.md`],
      { root, cwd: root, env: {}, denylist: [], deniedProgram: () => false },
    );
    const blank = " ".repeat([...words, "pkg/.env"].join(" ").length);
    expect(report.unmentioned[2] === `echo ${blank}; cat notes.md`).toBe(true);
  }, 20_000);
});
