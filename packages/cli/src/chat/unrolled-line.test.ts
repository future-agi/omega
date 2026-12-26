import { describe, expect, it } from "vitest";
import { unrolledLine } from "./unrolled-line.js";

describe("the plain form of a line", () => {
  it.each([
    ["(cp a b)", "cp a b"],
    ["( cp a b ) ", "cp a b"],
    ["{ cp a b; }", "cp a b"],
    ["(cd src && cp a b)", "cd src && cp a b"],
    ["{ cd src; cp a b; }", "cd src; cp a b"],
    ["true && (cp a b) || cp c d", "true; cp a b; cp c d"],
    ["! (cp a b)", "cp a b"],
    ["if [ -f a ]; then cp a b; fi", "true; cp a b"],
    ['if [[ -d "$X" && true ]]; then cp a b; fi', undefined],
    ["if ! test -d out; then mkdir out; fi", "true; mkdir out"],
    [
      "if grep -q x a; then cp a b; elif true; then cp a c; else cp a d; fi",
      "grep -q x a; cp a b; true; cp a c; cp a d",
    ],
    ["if true\nthen\n  cp a b\n  cp c d\nfi\n", "true; cp a b; cp c d"],
    ["for i in 1 2; do touch f$i; done", "touch f1; touch f2"],
    ["for i in {3..1}; do touch f${i}.txt; done", "touch f3.txt; touch f2.txt; touch f1.txt"],
    ["for f in a.md 'b.md'; do\n  cp \"$f\" out/\ndone", 'cp "a.md" out/; cp "b.md" out/'],
    ["for f in a b; do echo '$f' $fx \"$f\"; done", "echo '$f' ${fx} \"a\"; echo '$f' ${fx} \"b\""],
    [
      "for a in 1 2; do for b in x y; do touch $a$b; done; done",
      "touch 1x; touch 1y; touch 2x; touch 2y",
    ],
    [
      "for a in 1; do for b in b; do for ab in 9; do touch $a$b $ab; done; done; done",
      "touch 1b 9",
    ],
    ["for f in a b; do [ -e $f ] || touch $f; done", "true || touch a; true || touch b"],
    ["for f in a b; do cat $f | wc -l; done", "cat a | wc -l; cat b | wc -l"],
    ["(echo a > n.txt 2>&1)", "echo a > n.txt 2>&1"],
    ["mkdir -p out && for f in a b; do cp $f out/; done", "mkdir -p out; cp a out/; cp b out/"],
  ])("%s", (line, form) => {
    expect(unrolledLine(line)).toBe(form);
  });

  it.each([
    "cp a b",
    "cp a b; cp c d",
    "",
    "(",
    "()",
    "( )",
    "(cp a b",
    "cp a b)",
    "(cp a b) c",
    "(cp a b) > log",
    "(cp a b) &",
    "(cp a b) | cat",
    "cat a | (tee b)",
    "(cp a b) &&",
    "(cd src); cp a b",
    "if cd src; then cp a b; fi",
    "for d in a b; do cd $d; cp x y; done",
    "for f in *.md; do cp $f out; done",
    'for f in "$@"; do cp $f out; done',
    "for f in $X; do cp $f out; done",
    "for f in $(ls); do cp $f out; done",
    "for f in `ls`; do cp $f out; done",
    "for f in ~/a; do cp $f out; done",
    "for f; do cp $f out; done",
    "for f in a; do read f; cp $f out; done",
    "for f in a; do f=b; cp $f out; done",
    "for f in a; do f+=b cp $f out; done",
    "for f in a; do printf -v f b; cp $f out; done",
    "for f in a; do for f in b; do cp $f x; done; cp $f y; done",
    "for i in {1..1000}; do touch $i; done",
    "for i in 1; touch $i; done",
    "for i in 1; do touch $i",
    "while true; do cp a b; done",
    "until true; do cp a b; done",
    "case a in a) cp a b;; esac",
    "f() { cp a b; }; f",
    "function f { cp a b; }; f",
    "coproc (cp a b)",
    "if [ a > b ]; then cp a b; fi",
    "if [ -v x ]; then cp a b; fi",
    "if [[ $x -eq 1 ]]; then cp a b; fi",
    "if [ -f a ] > log; then cp a b; fi",
    'if [ "$(id)" ]; then cp a b; fi',
    "if true; then cp a b",
    "if true; cp a b; fi",
    "{ cp a b }",
    "(cp a\\ b)",
    "(cat <<E\nx\nE\n)",
    "(cp a b # c)\n)",
    "((i = 1))x",
    "a=(1 2); (cp a b)",
    `(${"cp a b; ".repeat(600)})`,
  ])("none: %s", (line) => {
    expect(unrolledLine(line)).toBeUndefined();
  });
});

describe("a long word of a test", () => {
  const line = (word: string): string => `if [ ${word} = x ]; then ls; fi`;

  it.each(["$00", '$a""', '$a"x"', '"$a"', '"$a/$b"', "${a}b"])(
    "is read at once, however often a piece of it comes (%#)",
    (piece) => {
      const begin = performance.now();
      for (const end of ["", "~"]) unrolledLine(line(`${piece.repeat(400)}${end}`));
      expect(performance.now() - begin).toBeLessThan(1_000);
    },
  );

  it.each([
    "$a",
    "${a}",
    '"$a"',
    '"$a$b"',
    '"$a/$b"',
    '"${a}.$b-$c"',
    "$a/b",
    '""',
    "'a b'",
    '"a b"',
  ])("is a plain word as before (%#)", (word) => expect(unrolledLine(line(word))).toBeDefined());
});
