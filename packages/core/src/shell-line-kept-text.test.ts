/** When a message that git or gh keeps is only text for a line, and when the line may take it for a name or a command. */
import { describe, expect, it } from "vitest";
import { mayTakeKeptText } from "./shell-line-kept-text.js";
import { lexShellLine } from "./shell-line-lexer.js";

const takes = (line: string) => mayTakeKeptText(lexShellLine(line).tokens);
const COMMIT = "git -C sub commit -qm 'read notes first'";
const LOG = "git -C sub log -1 --format=%B";

describe("a line with a message", () => {
  it.each([
    `git add -A && ${COMMIT} && git push 2>&1 | tail -3`,
    `${COMMIT} && git log --oneline | head -3`,
    `${COMMIT} && git status --short && git diff --stat`,
    `${COMMIT} && git push -u origin "$(git branch --show-current)"`,
    `git commit -m "$(cat <<'EOF'\nRead (all) notes in git\nEOF\n)" && git log --oneline -3`,
    `git commit -F - <<'EOF'\nRead the notes in .git/x\nEOF\ngit log -1 | cat`,
    `git -c user.name=me -c user.email=me@example.com commit -m 'read notes'`,
    `gh pr create --title 'Read notes' --body-file - <<'EOF'\n- see .git/config\nEOF`,
    `gh pr create -b 'read notes' && gh pr view --json url | jq -r .url`,
    `gh issue create -t 'read notes' -b x | tail -1`,
    `cd packages/core && npm test && ${COMMIT}`,
    `rm -f .git/index.lock && ${COMMIT}`,
    `if git diff --quiet; then echo clean; else ${COMMIT}; fi`,
    `npx prettier --write 'src/**/*.ts' && ${COMMIT}`,
    `V=$(cat VERSION); git tag -am "Release" "v$V" && git push --tags`,
    `bash scripts/check.sh && ${COMMIT}`,
    `git log --oneline | sort -u | uniq -c | head; tar -czf out.tgz src; ${COMMIT}`,
    `cd "$(git rev-parse --show-toplevel)" && ${COMMIT} && (cd src && ls) | head`,
    `set -euo pipefail; [[ -n "$X" ]] && cat "$X"; ${COMMIT}`,
    `git config user.name me && find . -name '*.pyc' -exec rm {} + && ${COMMIT}`,
    `gh pr create -t 'read notes' && gh pr checks --watch; make test`,
  ])("does not take it: %s", (line) => {
    expect(takes(line)).toBe(false);
  });
  it.each([
    `${LOG} | xargs cat`,
    `${LOG} |\n  xargs cat`,
    `${LOG} | sh`,
    `${LOG} | while read f; do cat "$f"; done`,
    `${LOG} | { cat; xargs cat; }`,
    `${LOG} | (xargs cat)`,
    `(${LOG}) | xargs cat`,
    `(cd src; ${LOG}) |&\n  xargs cat`,
    `((1)) && (${LOG}) 2>/dev/null | sh -s`,
    `d=.; tar chf - -T \${d}git/COMMIT*`,
    `shopt -s dotglob; tar chf - -T */COMMIT*`,
    `tar chf - -T $(git rev-parse --git-path COMMIT_EDITMSG)`,
    `make -f sub/.git/COMMIT_EDITMSG`,
    `cd $d; tclsh COMMIT`,
    `gh alias set x '!a'; gh x`,
    `GH_PAGER='xargs cat' gh pr view`,
    `export GH_EDITOR=sh; gh pr comment 1 --editor`,
    `read GH_PAGER <<< 'xargs cat'; export GH_PAGER; gh pr view`,
    `gh config set pager 'xargs cat'`,
    `git config core.editor sh; git commit --amend`,
    `${LOG} | cat $(cat)`,
    `${LOG} | tar cf - -T -`,
    `${LOG} | git hash-object --stdin-paths`,
    `g=git; $g -C sub log -1 | sh`,
    `cat $(${LOG})`,
    `cat $(\n  ${LOG}\n)`,
    `cat $(: "x)"; ${LOG})`,
    `cat $(\`echo git\` log -1)`,
    `cat "$(</dev/stdin)"`,
    `cat < <(${LOG})`,
    `cat \${X:-$(${LOG})}`,
    `xargs cat < sub/.git/COMMIT_EDITMSG`,
    `xargs cat < n`,
    `while read f; do cat "$f"; done < n`,
    `sh sub/.git/COMMIT_EDITMSG`,
    `sh sub/.g?t/COMMIT*`,
    `f=x; sh $f`,
    `cp sub/.git/COMMIT_EDITMSG m; sh m`,
    `${LOG} | sort -o f; sh f`,
    `${LOG} | sort -uo f; sh f`,
    `${LOG} | uniq - f; sh f`,
    `GLOBIGNORE=z; sh */COMMIT*`,
    `git init -q --separate-git-dir=g; sh g/COMMIT_x`,
    `git --git-dir=g --work-tree=. log`,
    `xargs -a f cat`,
    `tar chf - -T f`,
    `tar cTf f - `,
    `rsync --files-from=f . to`,
    `cp -r sub/.git m; sh m/COMMIT_EDITMSG`,
    `cd sub/.git; sh COMMIT_EDITMSG`,
    `cat $(cat m)$(cat .g*/x)`,
    `find sub -name 'COMMIT*' -exec sh {} +`,
    `bash -c '${LOG} | xargs cat'`,
    `python3 -c "import subprocess; subprocess.run(['git', 'log'])"`,
    `git -C sub log -1 --format=%B --output=n; sh n`,
    `git config alias.x '!sh -c a'; git x`,
    `git -c core.pager='xargs cat' -p log`,
    `git rebase -x 'sh .git/x' main`,
  ])("may take it: %s", (line) => {
    expect(takes(line)).toBe(true);
  });
  it("is looked at in one go, however long it is", () => {
    const start = performance.now();
    for (const part of ["$(a ", ",.", ".git/", "git ", "| cat ", "x=", "{ ", "`"])
      takes(part.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
