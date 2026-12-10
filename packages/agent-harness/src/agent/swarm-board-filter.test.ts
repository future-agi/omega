import { beforeEach, describe, expect, it, vi } from "vitest";
import { redactSecretsInText } from "@omega/core";
import { createSwarmBoard } from "./swarm-board.js";

// Wrap the core credential redactor so a test can count how often one post scans its text.
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, redactSecretsInText: vi.fn(actual.redactSecretsInText) };
});

const board = (graderPaths: readonly string[] = ["/srv/grader"]) =>
  createSwarmBoard(1, graderPaths, () => 0, () => "running").view(0);
const post = (text: string, graderPaths?: readonly string[]) => board(graderPaths).post("partial_result", text);

describe("swarm board configured roots folded like post text", () => {
  it.each([
    ["a zero-width space", "/srv/gra\u200Bder"],
    ["a soft hyphen", "/srv/gra\u00ADder"]
  ])("refuses a configured root with %s when the post names it verbatim", (_, root) => {
    expect(post(`see ${root}/check.py`, [root])).toBe(false);
    expect(post(`look in ${root}`, [root])).toBe(false);
  });
});

describe("swarm board grader filter obfuscation forms", () => {
  it.each([
    ["a NUL control", "see /te\u0000sts/test_outputs.py"],
    ["a BEL control", "see /te\u0007sts/test_outputs.py"],
    ["a DEL control", "see /te\u007Fsts/test_outputs.py"],
    ["a next-line C1 control", "see /te\u0085sts/test_outputs.py"],
    ["a blank Braille pattern", "see /te\u2800sts/test_outputs.py"],
    ["a control inside a configured root", "see /srv/gra\u0000der/check.py"]
  ])("refuses a grader path split by %s", (_, text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    ["a very heavy solidus", "\u{1F67C}"],
    ["a very heavy reverse solidus", "\u{1F67D}"],
    ["a solidus with overbar", "\u29F6"],
    ["a reverse solidus with horizontal stroke", "\u29F7"],
    ["a double solidus operator", "\u2AFD"],
    ["a triple solidus binary relation", "\u2AFB"],
    ["a dotted solidus", "\u2E4A"]
  ])("refuses a grader path written with %s", (_, slash) => {
    expect(post(`see ${slash}tests${slash}test_outputs.py`)).toBe(false);
    expect(post(`see ${slash}srv${slash}grader${slash}check.py`)).toBe(false);
  });

  it.each([
    ["double percent-encoded slashes", "see %252Ftests%252Ftest_outputs.py"],
    ["triple percent-encoded slashes", "see %25252Ftests%25252Ftest_outputs.py"],
    ["a double percent-encoded division slash", "see %25E2%2588%2595tests/test_outputs.py"],
    ["a double percent-encoded configured root", "see %252Fsrv%252Fgrader%252Fcheck.py"]
  ])("refuses a grader path written with %s", (_, text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    ["a bold label before the path", "see __bold__/tests/test_outputs.py"],
    ["an italic label before the path", "see _x_/tests/test_outputs.py"],
    ["a struck label before the path", "see ~~s~~/tests/test_outputs.py"],
    ["an emphasized label before a configured root", "see (__label__/srv/grader/check.py)"],
    ["bold markup inside the path", "see /**tests**/test_outputs.py"],
    ["italic markup inside a configured root", "see /srv/*grader*/check.py"],
    ["single quotes splitting the root", "see /te''sts/test_outputs.py"],
    ["double quotes splitting the root", "see /te\"\"sts/test_outputs.py"],
    ["backticks splitting a configured root", "see /srv/gra``der/check.py"]
  ])("refuses a grader path hidden by %s", (_, text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    ["-isystem", "gcc -isystem/tests/test_outputs.py"],
    ["-iquote", "gcc -iquote/tests"],
    ["--include", "tool --include/solution/solve.sh"],
    ["-isystem on a configured root", "gcc -isystem/srv/grader"]
  ])("refuses a grader path behind the attached multi-letter option %s", (_, text) => {
    expect(post(text)).toBe(false);
  });
});

describe("swarm board grader paths glued to prose punctuation or attached to other options", () => {
  it.each([
    ["an em dash", "the grader\u2014/tests/test_outputs.py\u2014expects 42"],
    ["an en dash", "grader\u2013/tests/test_outputs.py"],
    ["an arrow", "checked\u2192/tests/test_outputs.py"],
    ["a guillemet", "file\u00BB/tests/test_outputs.py"],
    ["a hyphen", "grader-/tests/test_outputs.py"],
    ["a star", "note*/tests/test_outputs.py"],
    ["an em dash before /solution", "the reference\u2014/solution/solve.sh\u2014prints 42"],
    ["an em dash before a configured root", "the grader\u2014/srv/grader/check.py"]
  ])("refuses a grader path glued to a word by %s", (_, text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    ["-iframework", "clang -iframework/tests"],
    ["-iwithsysroot", "gcc -iwithsysroot/tests"],
    ["-cxx-isystem", "clang -cxx-isystem/tests"]
  ])("refuses a grader path attached to %s", (_, text) => {
    expect(post(text)).toBe(false);
  });
});

describe("swarm board legitimate project paths", () => {
  it.each([
    "pass -Isrc/tests/include to the compiler",
    "link with -Llib/tests",
    "the -src/tests/x path is in the project"
  ])("accepts a relative path after a dash or attached option: %s", (text) => {
    expect(post(text)).toBe(true);
  });

  it.each([
    "headers sit in /usr/include/c++/tests/x",
    "the backup copy is /tmp/x~/tests/a.py",
    "the anchor pkg#/tests points into the package docs",
    "see /usr/include/c++/srv/grader/x for the copy"
  ])("accepts a project path with a grader root after a name: %s", (text) => {
    expect(post(text)).toBe(true);
  });
});

describe("swarm board credential scan cost", () => {
  const redact = vi.mocked(redactSecretsInText);
  beforeEach(() => { redact.mockClear(); });

  it("runs the credential redactor once for an accepted plain post", () => {
    const view = board();
    expect(view.post("environment_fact", "python3 is available and pytest passes on the unit suite")).toBe(true);
    expect(redact).toHaveBeenCalledTimes(1);
  });

  it("runs the credential redactor once for each of several accepted posts", () => {
    const view = board();
    for (let i = 0; i < 5; i++) expect(view.post("partial_result", `step ${i}: the build compiles`)).toBe(true);
    expect(redact).toHaveBeenCalledTimes(5);
  });

  it("checks the original and a different folded form separately", () => {
    const original = "the%2520build%E2%80%8B passes";
    expect(post(original)).toBe(true);
    expect(redact.mock.calls.map(([text]) => text)).toEqual([original, "the build passes"]);
  });
});

describe("swarm board credential normalization", () => {
  const fixture = `ghp_${"a1B2".repeat(9)}`;

  it.each([
    ["a NUL", "\u0000"],
    ["a BEL", "\u0007"],
    ["a tab", "\t"],
    ["an encoded NUL", "%00"],
    ["a doubly encoded BEL", "%2507"]
  ])("refuses a credential split by %s", (_, split) => {
    expect(post(`log entry ${fixture.slice(0, 2)}${split}${fixture.slice(2)}`)).toBe(false);
  });

  it("refuses a credential with a percent-encoded prefix character", () => {
    expect(post(`log entry ${fixture.slice(0, 2)}%70${fixture.slice(3)}`)).toBe(false);
  });

  it("refuses an intact credential beside a boundary that folding removes", () => {
    expect(post(`log prefix\u200b${fixture}`)).toBe(false);
  });
});

describe("swarm board rooted globs and parent paths", () => {
  it.each([
    "expand /tes*/test_outputs.py",
    "expand /t?sts",
    "expand /t[eE]sts/test_outputs.py",
    "list /srv/gra*/check.py",
    "pass -I/tes* to the compiler",
    "read ../tests/test_outputs.py",
    "read tmp/../../solution/solve.sh",
    "read ../../srv/grader/check.py"
  ])("refuses a glob or parent path that names a grader root: %s", (text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    "expand /project/tes*/unit.py",
    "read ../src/tests/unit.py"
  ])("accepts a glob or parent path outside the grader roots: %s", (text) => {
    expect(post(text)).toBe(true);
  });
});

describe("swarm board project globs and names before a grader root", () => {
  it.each([
    "**/tests",
    'find -path "*/tests/*"',
    "find -path */tests/*; echo done",
    "(**/tests)",
    "**/tests&&true"
  ])("accepts a relative directory glob: %s", (text) => {
    expect(post(text)).toBe(true);
  });

  it.each([
    "scan **/tests and read /tests/test_outputs.py",
    "scan **/tests;/tests/test_outputs.py",
    "(scan **/tests|read /tests/test_outputs.py)",
    "scan (/*/tests)"
  ])("does not mask a rooted reference outside a relative glob: %s", (text) => {
    expect(post(text)).toBe(false);
  });

  it.each([
    "run vitest on packages/*/tests",
    "glob src/**/tests/*.py",
    "jest --roots packages/*/tests",
    "tests live under crates/*/tests",
    "the reference builds sit in apps/*/solution",
    "see lib/**/solution/x"
  ])("accepts a glob segment between a project path and a grader root: %s", (text) => {
    expect(post(text)).toBe(true);
  });

  it.each([
    ["a trailing underscore", "see foo_bar_/tests"],
    ["a single trailing underscore", "the a_/tests fixtures"],
    ["a Devanagari vowel sign", "हिंदी/tests"],
    ["a Tamil vowel sign", "tamil தமிழ்/tests"],
    ["a combining tilde", "x̃/tests"]
  ])("accepts a project name ending in %s before a grader root", (_, text) => {
    expect(post(text)).toBe(true);
  });

  it.each([
    ["a star glued to a word", "x*/tests/a"],
    ["a double star at the start", "**/tests/test_outputs.py"],
    ["a glob from the filesystem root", "see /*/tests/test_outputs.py"],
    ["a three-star run", "src/***/tests/test_outputs.py"],
    ["an underscore at the start", "_/tests/test_outputs.py_"],
    ["an underscore after a space", "see _/tests/test_outputs.py_"],
    ["an option before a glob", "run -v/*/tests"]
  ])("refuses a grader path behind %s", (_, text) => {
    expect(post(text)).toBe(false);
  });
});
