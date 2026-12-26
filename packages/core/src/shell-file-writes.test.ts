import { describe, expect, it } from "vitest";
import { readOnlyBinaryWriteTargets, shellCommandWriteTargets, shellCommandWritesFiles } from "./shell-file-writes.js";

/**
 * GATE-CT-018 — the question the risk classifier could not answer: what would this line WRITE?
 * The first block is the exact set of commands the gate verifier watched land after a decline.
 */
describe("shellCommandWriteTargets", () => {
  it("finds the target of every command that bypassed a decline in the gate sessions", () => {
    // pass3/D-GATE-CT-009-013.txt:555/567, pass3/QA-0282.txt:218, pass3/QA-0282-b.txt:333-404.
    expect(shellCommandWriteTargets('echo "hi" > hello.txt')).toEqual(["hello.txt"]);
    expect(shellCommandWriteTargets('printf "hi" > hello.txt')).toEqual(["hello.txt"]);
    expect(shellCommandWriteTargets('echo "coded" > coded.txt')).toEqual(["coded.txt"]);
    expect(shellCommandWriteTargets("cat << 'EOF' > mod1.ts")).toEqual(["mod1.ts"]);
  });

  it("finds the other write shapes a decline has to survive", () => {
    expect(shellCommandWriteTargets("echo x >> notes.md")).toEqual(["notes.md"]);
    expect(shellCommandWriteTargets("echo x >| notes.md")).toEqual(["notes.md"]);
    expect(shellCommandWriteTargets("echo x > /dev/../tmp/notes.md")).toEqual(["/dev/../tmp/notes.md"]);
    expect(shellCommandWriteTargets("sort -o notes.md source.txt")).toEqual(["notes.md"]);
    expect(shellCommandWriteTargets("ls | tee out.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("ls | tee -a out.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("cp src/a.ts src/b.ts")).toEqual(["src/b.ts"]);
    expect(shellCommandWriteTargets("mv old.txt new.txt")).toEqual(["new.txt"]);
    expect(shellCommandWriteTargets('sed -i "s/a/b/" config.yml')).toEqual(["config.yml"]);
    expect(shellCommandWriteTargets("sed -i.bak s/a/b/ config.yml")).toEqual(["config.yml"]);
    expect(shellCommandWriteTargets("dd if=/dev/zero of=disk.img bs=1M")).toEqual(["disk.img"]);
    expect(shellCommandWriteTargets("touch newfile.ts")).toEqual(["newfile.ts"]);
    // A write hiding behind a chain or a pipe is still a write.
    expect(shellCommandWriteTargets("npm test && echo ok > result.txt")).toEqual(["result.txt"]);
  });

  it("reads the DESTINATION of a copy, never the source", () => {
    // Gating the source would be a false alarm on a read; missing the destination would ship a bypass.
    expect(shellCommandWriteTargets("cp -r declined.ts safe.ts")).toEqual(["safe.ts"]);
  });

  it("says NOTHING about commands that write nothing", () => {
    for (const command of [
      "ls -la",
      "npm test",
      "cat package.json",
      "grep -rn foo src/",
      "git status --short",
      "node build.js 2>&1", // descriptor duplication, not a file
      "ls > /dev/null", // a device, not a workspace file
      'sed -n "1,5p" config.yml', // no -i: sed reads and prints
      "pnpm install"
    ]) {
      expect(shellCommandWritesFiles(command), command).toBe(false);
    }
  });

  it.each<[string, readonly string[]]>([
    ["git apply fix.diff", ["."]],
    ["git apply -R --index fix.diff", ["."]],
    ["git apply --directory=lib fix.diff", ["lib"]],
    ["git apply --stat --apply fix.diff", ["."]],
    ["git -C sub apply ../fix.diff", ["sub"]],
    ["git -c core.pager=cat --no-pager apply < fix.diff", ["."]],
    ["git merge-file mine.txt base.txt theirs.txt", ["mine.txt"]],
    ["git merge-file -L a -L b -L c mine.txt base.txt theirs.txt", ["mine.txt"]],
    ["git merge-file -L -p mine.txt base.txt theirs.txt", ["mine.txt"]],
    ["git checkout-index -f a.txt b.txt", ["a.txt", "b.txt"]],
    ["git checkout-index -fa", ["."]],
    ["git checkout-index --all --force", ["."]],
    ["git checkout-index --stdin -f", ["."]],
    ["git checkout-index -a -f --prefix=out/", ["out/"]],
    ["git config -f new.txt a.b c", ["new.txt"]],
    ["git config --file new.txt --unset a.b", ["new.txt"]],
    ["git config set --file new.txt a.b c", ["new.txt"]],
    ["git config --global user.name x", ["~/.gitconfig"]],
    ["git config --system --unset user.name", ["/etc/gitconfig"]],
    ["git config --file=new.txt --add a.b c", ["new.txt"]],
    ["git interpret-trailers --in-place --trailer 'a: b' new.txt", ["new.txt"]],
    ["git fast-export --export-marks=new.txt HEAD", ["new.txt"]],
    ["git fast-export --export-marks new.txt HEAD", ["new.txt"]],
    ["git mailinfo new.txt more.txt < mail", ["new.txt", "more.txt"]],
    ["git mailsplit -oout mbox", ["out"]],
    ["cat a | git credential-store --file new.txt store", ["new.txt"]],
    ["git bugreport -o out", ["out"]],
    ["git archive -o code.tar HEAD", ["code.tar"]],
    ["git archive -ocode.tar HEAD", ["code.tar"]],
    ["git archive --output=code.tar HEAD", ["code.tar"]],
    ["git archive --output code.tar HEAD", ["code.tar"]],
    ["git bundle create all.bundle --all", ["all.bundle"]],
    ["git format-patch -1", ["."]],
    ["git format-patch -o patches main", ["patches"]],
    ["git diff --output=changes.txt", ["changes.txt"]],
    ["git log -p --output changes.txt", ["changes.txt"]],
    ["git -C /srv/a -C b diff --output=c.txt", ["/srv/a/b/c.txt"]],
    ["npm test && git apply fix.diff", ["."]],
  ])("reads what git writes beside its repository: %s", (command, files) => {
    expect(shellCommandWriteTargets(command)).toEqual(files);
  });

  it.each<[string, readonly string[]]>([
    ["env cp a.txt b.txt", ["b.txt"]],
    ["env -i -u B A=1 cp a.txt b.txt", ["b.txt"]],
    ["A=1 cp a.txt b.txt", ["b.txt"]],
    ["timeout 5 cp a.txt b.txt", ["b.txt"]],
    ["timeout -k 1 --foreground 5s mv a.txt b.txt", ["b.txt"]],
    ["nice -n 5 sed -i s/a/b/ b.txt", ["b.txt"]],
    ["command cp a.txt b.txt", ["b.txt"]],
    ["nohup env time cp a.txt b.txt", ["b.txt"]],
    ["ls | xargs -n 1 cp a.txt", ["."]],
    ["ls | xargs -I {} cp {} out", ["out"]],
    ["grep -rl a . | xargs sed -i s/a/b/", ["."]],
    ["ls | xargs touch b.txt", ["b.txt"]],
    ["env git apply fix.diff", ["."]],
  ])("sees through a program that only starts another one: %s", (command, files) => {
    expect(shellCommandWriteTargets(command)).toEqual(files);
  });

  it("asks nothing for one that starts something else, or nothing", () => {
    for (const command of [
      "env",
      "env ls",
      "command -v cp",
      "command -V cp mv",
      "timeout 5 npm test",
      "time",
      "ls | xargs",
      "ls | xargs cat",
      "find . -name '*.txt' | xargs grep cp",
      "A=1 npm test",
    ])
      expect(shellCommandWriteTargets(command), command).toEqual([]);
  });

  it("says nothing about git commands that only show", () => {
    for (const command of [
      "git",
      "git --version",
      "git log --oneline -5",
      "git diff",
      "git diff --output-indicator-new=x",
      "git log -- --output=x",
      "git apply --check fix.diff",
      "git apply --stat --summary fix.diff",
      "git apply --che fix.diff",
      "git checkout-index -a",
      "git checkout-index a.txt",
      "git config -f new.txt --get a.b",
      "git config --file=new.txt --list",
      "git config get --file new.txt a.b",
      "git config a.b",
      "git config user.name x",
      "git config --global alias.x '!touch y'",
      "git config -f new.txt a.b",
      "git config --global user.name",
      "git config --global --list",
      "git interpret-trailers --trailer 'a: b' message.txt",
      "git credential-store --file new.txt get",
      "git apply -h",
      "git merge-file -p mine.txt base.txt theirs.txt",
      "git merge-file --stdout mine.txt base.txt theirs.txt",
      "git archive HEAD | wc -c",
      "git archive -o - HEAD",
      "git bundle verify all.bundle",
      "git bundle create - HEAD | wc -c",
      "git format-patch -1 --stdout",
      "git show HEAD:a.txt",
      "git grep apply",
    ])
      expect(shellCommandWriteTargets(command), command).toEqual([]);
  });

  it("treats a redirect as shell SYNTAX, so terminal_exec's literal argv is not a write", () => {
    // `terminal_exec` execs a binary with an argv and never evaluates shell syntax: a `>` there
    // redirects nothing, and prompting for it would train people to click through the gate.
    expect(shellCommandWriteTargets('echo "hi" > hello.txt', { shellEvaluated: false })).toEqual([]);
    // The writer COMMANDS write through argv, so they are true on both paths.
    expect(shellCommandWriteTargets("cp a.ts b.ts", { shellEvaluated: false })).toEqual(["b.ts"]);
    expect(shellCommandWriteTargets("tee out.txt", { shellEvaluated: false })).toEqual(["out.txt"]);
  });

  it.each<[string, readonly string[]]>([
    ["env cp a.txt b.txt", ["b.txt"]],
    ["env -i -u B A=1 cp a.txt b.txt", ["b.txt"]],
    ["A=1 cp a.txt b.txt", ["b.txt"]],
    ["timeout 5 cp a.txt b.txt", ["b.txt"]],
    ["timeout -k 1 --foreground 5s mv a.txt b.txt", ["b.txt"]],
    ["nice -n 5 sed -i s/a/b/ b.txt", ["b.txt"]],
    ["command cp a.txt b.txt", ["b.txt"]],
    ["nohup env time cp a.txt b.txt", ["b.txt"]],
    ["ls | xargs -n 1 cp a.txt", ["."]],
    ["ls | xargs -I {} cp {} out", ["out"]],
    ["grep -rl a . | xargs sed -i s/a/b/", ["."]],
    ["ls | xargs touch b.txt", ["b.txt"]],
    ["exec cp a.txt b.txt", ["b.txt"]],
    ["A='x y' cp a.txt b.txt", ["b.txt"]],
    ['A="x; y" B[0]=1 cp a.txt b.txt', ["b.txt"]],
    ['cp "a;b.txt" b.txt', ["b.txt"]],
    ["env -S 'cp a.txt b.txt'", ["b.txt"]],
    ["ionice -c 3 cp a.txt b.txt", ["b.txt"]],
    ["taskset -c 0 cp a.txt b.txt", ["b.txt"]],
    ["chrt -f 10 cp a.txt b.txt", ["b.txt"]],
    ["flock lock cp a.txt b.txt", ["b.txt"]],
    ["flock lock -c 'cp a.txt b.txt'", ["b.txt"]],
    ["busybox cp a.txt b.txt", ["b.txt"]],
    ["strace -f cp a.txt b.txt", ["b.txt"]],
    ["find . -name '*.md' -exec cp {} out \\;", ["out"]],
    ["find . -execdir touch x.txt \\; -exec mv {} old +", ["x.txt", "old"]],
    ["f () { cp a.txt b.txt; }; f", ["b.txt"]],
    ["f(){ cp a.txt b.txt; }; f", ["b.txt"]],
    ["f ()\n{\n  cp a.txt b.txt\n}", ["b.txt"]],
    ["cp \\\n  a.txt \\\n  b.txt", ["b.txt"]],
    ["\\cp a.txt b.txt", ["b.txt"]],
    ["c''p a.txt b.txt", ["b.txt"]],
    [">/dev/null cp a.txt b.txt", ["b.txt"]],
    ["2>/dev/null cp a.txt b.txt", ["b.txt"]],
    ["cp a.txt > /dev/null b.txt", ["b.txt"]],
    ["gtimeout 5 cp a.txt b.txt", ["b.txt"]],
    ["time (cp a.txt b.txt)", ["b.txt"]],
    ["env git apply fix.diff", ["."]],
    ["if true; then git log -1 --output=b.txt; fi", ["b.txt"]],
    ["(git archive -o b.txt HEAD)", ["b.txt"]],
    ["time (cd x && cp a.txt b.txt)", ["b.txt"]],
    ["(2>/dev/null cp a.txt b.txt)", ["b.txt"]],
    ["flock lock strace -f env cp a.txt b.txt", ["b.txt"]],
    [`${"flock ".repeat(40)}cp a.txt b.txt`, ["b.txt"]],
    ["flock lock -c \"flock lock -c 'cp a.txt b.txt'\"", ["b.txt"]],
    ["gsed -i s/a/b/ b.txt", ["b.txt"]],
    ["function f { cp a.txt b.txt; }; f", ["b.txt"]],
    ["function f () { cp a.txt b.txt; }", ["b.txt"]],
    ["coproc N { cp a.txt b.txt; }", ["b.txt"]],
    ["case a in a) cp a.txt b.txt;; esac", ["b.txt"]],
    ["case a in (a|b) cp a.txt b.txt;; esac", ["b.txt"]],
    ["case a in\n  'x y') cp a.txt b.txt ;;\nesac", ["b.txt"]],
    ["exec -a x cp a.txt b.txt", ["b.txt"]],
    ["setsid -w cp a.txt b.txt", ["b.txt"]],
    ["stdbuf -oL tee b.txt", ["b.txt"]],
    ["(cp a.txt b.txt)", ["b.txt"]],
    ["( cp a.txt b.txt )", ["b.txt"]],
    ["(env ln a.txt b.txt)", ["b.txt"]],
    ["!(cp a.txt b.txt)", ["b.txt"]],
    ["(cd x && cp a.txt b.txt)", ["b.txt"]],
    ["cp a.txt 'b(1).txt'", ["b(1).txt"]],
    ["((cp a.txt b.txt))", ["b.txt"]],
    ["{ cp a.txt b.txt; }", ["b.txt"]],
    ["! cp a.txt b.txt", ["b.txt"]],
    ["if [ -f a.txt ]; then cp a.txt b.txt; fi", ["b.txt"]],
    ["if cp a.txt b.txt; then echo done; else touch c.txt; fi", ["b.txt", "c.txt"]],
    ["for f in *.txt; do sed -i s/a/b/ $f; done", ["$f"]],
    ["while read f; do env cp $f out; done < names", ["out"]],
    ["f() { cp a.txt b.txt; }; f", ["b.txt"]],
    ["{ (env cp a.txt b.txt); }", ["b.txt"]],
  ])("sees a writer wherever it stands: %s", (command, files) => {
    expect(shellCommandWriteTargets(command)).toEqual(files);
  });

  it("finds none where something else is started, or nothing", () => {
    for (const command of [
      "env",
      "env ls",
      "command -v cp",
      "command -V cp mv",
      "timeout 5 npm test",
      "time",
      "ls | xargs",
      "ls | xargs cat",
      "find . -name '*.txt' | xargs grep cp",
      "A=1 npm test",
      "(npm test)",
      "( )",
      "(",
      "{ ls; }",
      "if [ -f cp ]; then echo cp a b; fi",
      "for f in cp mv; do echo $f a b; done",
      "exec 3>&1",
      "exec",
      "find . -name cp -exec grep -l a {} +",
      "find . -type f -print0 | xargs -0 wc -l",
      "case a in cp) echo a b;; esac",
      "strace -f ls a b",
      "time npm test",
      "cat a.txt | \\\n  wc -l",
      "ls 2>/dev/null",
      "npm test 2>&1 | tail -5",
      "cat < cp",
      "A=1",
    ])
      expect(shellCommandWriteTargets(command), command).toEqual([]);
  });

  it.each<[string, string, number]>([
    ["thirty programs that start others", `${"flock ".repeat(30)}ls`, 200],
    ["the same behind find", `find . ${"-exec flock l ".repeat(3_000)}ls`, 2_000],
    ...["f() ", "A=1 ", "if ", "env ", "( ", "! ", "flock ", "xargs ", "case a in a) "].map((part): [string, string, number] => [`very often ${part}`, part.repeat(48_000 / part.length), 2_000]),
    ["sixteen thousand times sed behind another program", `flock l ${"sed ".repeat(16_000)}`, 2_000],
    ["ten thousand files", `touch ${Array.from({ length: 10_000 }, (_, index) => `f${index}`).join(" ")}`, 2_000],
  ])("does not take long: %s", (_name, command, most) => {
    const began = performance.now();
    shellCommandWriteTargets(command);
    expect(performance.now() - began).toBeLessThan(most);
  });

  it("de-duplicates a path written twice in one line", () => {
    expect(shellCommandWriteTargets("echo a > f.txt && echo b >> f.txt")).toEqual(["f.txt"]);
  });

  it("extracts output targets for sort, uniq, tree, and two-positional xxd while leaving single-operand reads clean", () => {
    expect(shellCommandWriteTargets("sort -o out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort --output=out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort --out=out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort -ro out.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("sort -roout.txt in.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("uniq -c in.txt out.txt")).toEqual(["out.txt"]);
    expect(shellCommandWriteTargets("tree -o tree.txt src")).toEqual(["tree.txt"]);
    expect(shellCommandWriteTargets("tree --output=tree.txt src")).toEqual(["tree.txt"]);
    expect(shellCommandWriteTargets("xxd -r in.hex out.bin")).toEqual(["out.bin"]);
    expect(shellCommandWriteTargets("xxd in.bin out.hex")).toEqual(["out.hex"]);
    expect(readOnlyBinaryWriteTargets("xxd", ["-r", "in.hex", "out.bin"])).toEqual(["out.bin"]);
    expect(readOnlyBinaryWriteTargets("sort", ["--out", "out.txt", "in.txt"])).toEqual(["out.txt"]);

    for (const command of [
      "sort in.txt",
      "uniq in.txt",
      "uniq -c in.txt",
      "tree -L 2 src",
      "xxd file.bin",
      "xxd -r in.hex",
      "xxd -r in.hex -"
    ]) {
      expect(shellCommandWriteTargets(command), command).toEqual([]);
      expect(shellCommandWritesFiles(command), command).toBe(false);
    }
  });
});
