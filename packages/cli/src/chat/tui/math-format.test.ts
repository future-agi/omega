import { describe, expect, it } from "vitest";
import { latexToUnicode, splitInlineMath, parseBlockMathAt, hasInlineMath } from "./math-format.js";

describe("latexToUnicode — superscripts", () => {
  it("maps a single-char exponent", () => {
    expect(latexToUnicode("x^2")).toBe("x²");
    expect(latexToUnicode("e^x")).toBe("eˣ");
  });

  it("maps a braced multi-char exponent", () => {
    expect(latexToUnicode("x^{10}")).toBe("x¹⁰");
    expect(latexToUnicode("x^{n+1}")).toBe("xⁿ⁺¹");
    expect(latexToUnicode("2^{-1}")).toBe("2⁻¹");
  });

  it("degrades an unmappable exponent to raw source (never a wrong glyph)", () => {
    // no superscript form for a full greek letter → keep the LaTeX verbatim
    expect(latexToUnicode("x^{\\alpha}")).toBe("x^{\\alpha}");
  });

  it("leaves a trailing caret with no argument literal", () => {
    expect(latexToUnicode("a^")).toBe("a^");
  });
});

describe("latexToUnicode — subscripts", () => {
  it("maps single and braced subscripts", () => {
    expect(latexToUnicode("x_1")).toBe("x₁");
    expect(latexToUnicode("x_n")).toBe("xₙ");
    expect(latexToUnicode("a_{ij}")).toBe("aᵢⱼ");
    expect(latexToUnicode("H_{2}O")).toBe("H₂O");
  });

  it("degrades an unmappable subscript to raw source", () => {
    expect(latexToUnicode("x_{q}")).toBe("x_{q}"); // no subscript 'q'
  });
});

describe("latexToUnicode — symbols", () => {
  it("maps greek letters (both cases)", () => {
    expect(latexToUnicode("\\alpha")).toBe("α");
    expect(latexToUnicode("\\beta \\gamma")).toBe("β γ");
    expect(latexToUnicode("\\Omega")).toBe("Ω");
    expect(latexToUnicode("\\pi r^2")).toBe("π r²");
  });

  it("maps operators, relations, and arrows", () => {
    expect(latexToUnicode("a \\times b")).toBe("a × b");
    expect(latexToUnicode("a \\leq b")).toBe("a ≤ b");
    expect(latexToUnicode("x \\to y")).toBe("x → y");
    expect(latexToUnicode("a \\rightarrow b")).toBe("a → b");
    expect(latexToUnicode("\\sum \\int \\infty")).toBe("∑ ∫ ∞");
    expect(latexToUnicode("A \\subseteq B")).toBe("A ⊆ B");
  });

  it("unwraps font/text commands to their inner content", () => {
    expect(latexToUnicode("\\text{hi}")).toBe("hi");
    expect(latexToUnicode("\\mathbf{x} + \\mathrm{d}t")).toBe("x + dt");
  });

  it("maps blackboard-bold letters", () => {
    expect(latexToUnicode("\\mathbb{R}")).toBe("ℝ");
    expect(latexToUnicode("\\mathbb{Z}^n")).toBe("ℤⁿ");
  });

  it("unescapes escaped literals", () => {
    expect(latexToUnicode("\\$5")).toBe("$5");
    expect(latexToUnicode("100\\%")).toBe("100%");
    expect(latexToUnicode("\\{a\\}")).toBe("{a}");
  });
});

describe("latexToUnicode — fractions and roots", () => {
  it("renders simple fractions without parens", () => {
    expect(latexToUnicode("\\frac{1}{2}")).toBe("1/2");
    expect(latexToUnicode("\\frac{a}{b}")).toBe("a/b");
  });

  it("parenthesizes multi-glyph fraction parts", () => {
    expect(latexToUnicode("\\frac{a+b}{c}")).toBe("(a+b)/c");
    expect(latexToUnicode("\\frac{1}{n+1}")).toBe("1/(n+1)");
  });

  it("renders roots, using dedicated glyphs for square/cube", () => {
    expect(latexToUnicode("\\sqrt{x}")).toBe("√x");
    expect(latexToUnicode("\\sqrt{a+b}")).toBe("√(a+b)");
    expect(latexToUnicode("\\sqrt[3]{x}")).toBe("∛x");
  });

  it("drops \\left/\\right sizing hints but keeps the delimiter", () => {
    expect(latexToUnicode("\\left(\\frac{1}{2}\\right)")).toBe("(1/2)");
  });
});

describe("latexToUnicode — robustness (never throws, degrades to raw)", () => {
  it("keeps an unknown command verbatim", () => {
    expect(latexToUnicode("\\notacommand x")).toBe("\\notacommand x");
  });

  it("never throws on malformed input", () => {
    for (const bad of ["\\frac{1}", "\\sqrt", "x^", "_", "\\", "{{{", "\\frac", "^{", "$"]) {
      expect(() => latexToUnicode(bad)).not.toThrow();
    }
  });

  it("collapses spacing commands to spaces", () => {
    expect(latexToUnicode("a\\,b")).toBe("a b");
    expect(latexToUnicode("a\\quad b")).toBe("a  b");
  });
});

describe("splitInlineMath — currency safety (never mangle non-math $)", () => {
  it("leaves currency amounts literal", () => {
    const segs = splitInlineMath("$20,000 and $30,000");
    expect(segs).toEqual([{ kind: "text", value: "$20,000 and $30,000" }]);
  });

  it("leaves an opener followed by a space literal", () => {
    expect(splitInlineMath("cost is $ 5")).toEqual([{ kind: "text", value: "cost is $ 5" }]);
  });

  it("rejects a closer immediately followed by a digit", () => {
    expect(splitInlineMath("$x$2")).toEqual([{ kind: "text", value: "$x$2" }]);
  });

  it("treats \\$ as a literal dollar", () => {
    expect(splitInlineMath("pay \\$5 now")).toEqual([{ kind: "text", value: "pay $5 now" }]);
  });
});

describe("splitInlineMath — real inline math", () => {
  it("splits prose around an inline formula and converts it", () => {
    const segs = splitInlineMath("energy is $E = mc^2$ today");
    expect(segs).toEqual([
      { kind: "text", value: "energy is " },
      { kind: "math", value: "E = mc²" },
      { kind: "text", value: " today" }
    ]);
  });

  it("handles two formulas on one line", () => {
    const segs = splitInlineMath("$\\alpha$ and $\\beta$");
    expect(segs.filter((s) => s.kind === "math").map((s) => s.value)).toEqual(["α", "β"]);
  });

  it("does not treat a $ inside math as a closer when escaped", () => {
    const segs = splitInlineMath("$a \\$ b$");
    expect(segs).toEqual([{ kind: "math", value: "a $ b" }]);
  });
});

describe("hasInlineMath", () => {
  it("is a cheap $-presence check", () => {
    expect(hasInlineMath("no math here")).toBe(false);
    expect(hasInlineMath("has $x$")).toBe(true);
  });
});

describe("parseBlockMathAt", () => {
  it("parses a multi-line $$ … $$ block", () => {
    const block = parseBlockMathAt(["$$", "E = mc^2", "$$", "after"], 0);
    expect(block).not.toBeNull();
    expect(block!.body).toEqual(["E = mc²"]);
    expect(block!.next).toBe(3);
  });

  it("parses a single-line $$ … $$ block", () => {
    const block = parseBlockMathAt(["$$E = mc^2$$"], 0);
    expect(block!.body).toEqual(["E = mc²"]);
    expect(block!.next).toBe(1);
  });

  it("returns null when there is trailing text after a same-line closer", () => {
    expect(parseBlockMathAt(["$$ x $$ trailing"], 0)).toBeNull();
  });

  it("returns null for an unterminated block (degrades to prose)", () => {
    expect(parseBlockMathAt(["$$", "a", "b"], 0)).toBeNull();
  });

  it("returns null for a non-$$ line", () => {
    expect(parseBlockMathAt(["plain text"], 0)).toBeNull();
    expect(parseBlockMathAt(["$5 only"], 0)).toBeNull();
  });
});
