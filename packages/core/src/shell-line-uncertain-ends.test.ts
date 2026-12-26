/** Lines whose parts have no certain end are not allowed past a rule. All others are judged as before. */
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

/** A busy machine needs several times the usual time for the deeper lines. */
vi.setConfig({ testTimeout: 60_000 });

const grade = (command: string, policy?: OmegaWorkerCommandApprovalPolicy) =>
  createOmegaWorkerCommandApproval({ command, ...(policy === undefined ? {} : { policy }) });

describe("a `{` in a `${…}`, which not all shells count", () => {
  it.each([
    "echo ${x:-{} # }; touch mark",
    "echo ${x:-{a} # }; touch mark",
    'echo ${x:-{} "}" # }; touch mark',
    "zsh -c 'echo ${x:-{} # }; touch mark'",
    "bash -c \"zsh -c 'echo \\${x:-{} # }; touch mark'\"",
    "echo ${x:-\\\\{} # }; touch mark",
    "echo ${x:-$${a} # }; touch mark",
    "echo ${x:-\\${a} # }; touch mark",
    "echo ${x#{} # }; touch mark",
    'echo ${x%%"}"{1..2} # }; touch mark',
    "echo ${x:-{} # } && touch mark",
  ])("holds back no command of either reading: %j", (line) => {
    expect(grade(line, { deny: ["touch"] }).decision).toBe("denied");
    expect(grade(line, { requireApprovalFor: ["touch"] }).decision).toBe("requires_approval");
    expect(grade(line, { allow: ["echo"] }).decision).toBe("denied");
  });

  it("is rated by the commands of both readings", () => {
    for (const policy of [undefined, { allow: ["*"] }, { deny: ["npm publish"] }]) {
      for (const line of ["echo ${x:-{} # }; s''udo ls", "x=${x:-{} # }\ns''udo ls"]) {
        expect(grade(line, policy).decision).toBe(grade("s''udo ls", policy).decision);
      }
    }
  });

  it.each([
    "echo ${x:-{}}",
    'echo ${x:-{"a":1}}',
    'curl -d "${BODY:-{}}" localhost',
    "echo ${x:-{a,b}}",
    'echo "${x:-{}}"; curl -d "$x" localhost',
  ])("is judged as before in %j", (line) => {
    for (const policy of [
      undefined,
      { allow: ["echo", "curl"] },
      { deny: ["git push"] },
      { requireApprovalFor: ["git push"] },
    ]) {
      expect(grade(line, policy).decision).toBe(grade("curl localhost", policy).decision);
    }
  });
});

it.each([
  "echo ${x:-{} # } $'\\c'; touch mark",
  "echo $'\\c' ${x:-{} # }; touch mark",
  "echo $'\\c' ${x#{} # }; touch mark",
  "echo $'\\c\\\\' ${x:-{} # }; touch mark",
  "echo ${x:-{} # } $'\\c' | touch mark",
])("is not allowed past a rule where a shell may mix the two readings: %j", async (line) => {
  const sandbox = new LocalSandbox({ mode: "local", root: tmpdir(), commandDenylist: ["touch"] });
  const { refusal } = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
  expect(refusal).toBeDefined();
  expect(grade(line, { deny: ["touch"] }).decision).not.toBe("allowed");
  expect(grade(line, { requireApprovalFor: ["touch"] }).decision).toBe("requires_approval");
  expect(grade(line, { allow: ["echo"] }).decision).toBe("denied");
  expect(grade(line).decision).toBe("allowed");
});

it("is not allowed past a rule in a script whose signs a line writes with a backslash", async () => {
  const sandbox = new LocalSandbox({ mode: "local", root: tmpdir(), commandDenylist: ["touch"] });
  const script = "echo ${x:-{} # } $'\\c'; touch mark";
  for (const shell of ["zsh", "bash"]) {
    const line = `${shell} -c ${script.replace(/\W/g, "\\$&")}`;
    const { refusal } = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
    expect([shell, refusal]).not.toEqual([shell, undefined]);
  }
});

it("matches a deny rule with a command of the simpler reading, where the two differ", () => {
  const line = "${x:-`# }`\ntouch mark}";
  expect(grade(line, { deny: ["touch"] }).decision).toBe("denied");
  expect(grade(line, { requireApprovalFor: ["touch"] }).decision).toBe("requires_approval");
});

it("is not allowed past a rule beside a backtick part", () => {
  const line = "echo ${x:-{} # } `a`; touch mark";
  expect(grade(line, { deny: ["touch"] }).decision).not.toBe("allowed");
  expect(grade(line, { requireApprovalFor: ["touch"] }).decision).toBe("requires_approval");
});

describe("the words of a `[[`, a `case` or a `for`", () => {
  it.each([
    "[[ ${x:-} #} ]]\ntouch mark",
    "[[ a = b; touch mark",
    "bash -c '[[ a = b; touch mark'",
  ])("are covered by no allow list when they have no end: %j", (line) => {
    expect(grade(line, { allow: ["echo"] }).decision).toBe("denied");
    expect(grade(line).decision).toBe("allowed");
  });

  it.each([
    "[[ -f a ]] && echo b",
    "if [[ $x == a* && -n $y ]]; then echo a; fi",
    "case $x in a|b) echo a;; *) echo b;; esac",
    "for f in a b; do echo $f; done",
    "bash -c 'for f in a b; do [[ -f $f ]] && echo $f; done'",
  ])("are judged as before when they have one: %j", (line) => {
    for (const policy of [undefined, { allow: ["echo"] }, { deny: ["git push"] }]) {
      expect(grade(line, policy).decision).toBe("allowed");
    }
  });
});

describe("a sum in the old form", () => {
  it.each([
    "echo $[ (1+2)*3 ]",
    "echo $[ a || !b ]",
    "echo $[ a & 1 ]",
    "echo $[ i > 3 ]",
    "echo $[ i < 3 ? 1 : 2 ]",
    "echo $[ 1 << 4 ]\necho 4 5",
    "echo $[ $a * 2 ]",
    'echo $[ "$a" * 2 ]',
    "echo $[ a[1] + $(echo 1) * $((2 | 3)) ]",
    "echo $[ $[ 1 + 2 ] * 3 ]",
    "echo $[ (${a} - 1) ]",
    "echo $[ (${x:-1} + 1) ]",
    "echo $[ (`echo 3` - start) / 60 ]",
    "echo $[ ((${a} + 1) * 3) / 2 ]",
    'x=$[ $a * 2 ]; echo "$x"',
    "if [ $[ i & 1 ] = 0 ]; then echo a; fi",
  ])("is judged as before: %j", (line) => {
    for (const policy of [
      undefined,
      { allow: ["*"] },
      { allow: ["echo", "["] },
      { deny: ["git push"] },
      { requireApprovalFor: ["git push"] },
    ]) {
      expect(grade(line, policy).decision).toBe("allowed");
    }
  });
});

const nest = (open: string, inner: string, close: string) => (levels: number) =>
  `echo ${open.repeat(levels)}${inner}${close.repeat(levels)}`;
describe.each<[string, (levels: number) => string]>([
  ["$(…)", nest("$(echo ", "a", ")")],
  ['"$(…)"', nest('"$(echo ', "a", ')"')],
  ["${…}", nest("${x:-", "a", "}")],
  ['"${…}"', nest('"${x:-', "a", '}"')],
  ["$[…]", nest("$[1+", "1", "]")],
  ["$((…))", nest("$((1+", "1", "))")],
  ["$(…) in $((…))", (levels) => nest("$((1+$(echo ", "1", ")))")(Math.ceil(levels / 2))],
  ["<(…)", nest("<(cat ", "a", ")")],
])("levels of %s", (_name, form) => {
  it("are read up to the eighth", () => {
    expect(grade(form(8), { deny: ["git push"] }).decision).toBe("allowed");
    expect(grade(form(8), { requireApprovalFor: ["git push"] }).decision).toBe("allowed");
    expect(grade(form(8), { allow: ["echo", "cat"] }).decision).toBe("allowed");
  });
});

it.each([
  "git commit -m \"$(cat <<'EOF'\nIt's (almost) done: a) and b)\nEOF\n)\"",
  "cat <<EOF\nEOF) is not the end\nEOF",
  "echo $((x['a']))",
  'echo $((m["k"]))',
  "echo $(( $(f ')') + 1 ))",
  'echo "${X:-it\'s}"',
  "echo \"${X:-'{}'}\"",
  'echo "Rotated \\`$file\' at `date`."',
  "echo 'no end",
  'dir "C:\\Program Files (x86)\\"',
  'Write-Host "one`ntwo"',
  'Write-Host "Home $($x)`n"',
  'Write-Host "Total: $($a[0].Count)`t$($b.Count)"',
  'Write-Host "Total: $((Get-ChildItem).Count)`n"',
  'Write-Host "say `"hi`""',
  'Write-Host "a `"$($x)`" b"',
  'Write-Host "path: `"$env:TEMP`""',
  'Start-Process $exe -ArgumentList "/i `"$($msi)`" /qn"',
  'git commit -m "fix `"$($name)`" again"',
  '"$(Get-Date -Format yyyy)`n"',
  'echo "now: `date`"; echo "a; git push"',
  'echo "run \\`ls\\`"; echo "a; git push"',
  "echo (it's)",
])("%j is judged as before", (line) => {
  expect(grade(line, { deny: ["git push"] }).decision).toBe("allowed");
  expect(grade(line, { requireApprovalFor: ["git push"] }).decision).toBe("allowed");
});
