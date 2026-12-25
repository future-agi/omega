import { describe, expect, it } from "vitest";
import { formulaText, latexToUnicode, splitInlineMath, parseBlockMathAt, hasInlineMath, withPlainFormulas } from "./math-format.js";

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

describe("formulaText — what a person reads", () => {
  it.each([
    ["\\text{Mean}=\\frac{\\text{sum of all values}}{\\text{number of values}}", "Mean = (sum of all values) / (number of values)"],
    ["\\frac{2+4+6}{3}=4", "(2 + 4 + 6) / 3 = 4"],
    ["\\bar{x}=\\frac{1}{n}\\sum_{i=1}^{n}x_i", "x̄ = 1/n · ∑ᵢ₌₁ⁿ xᵢ"],
    ["x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}", "x = (-b ± √(b² - 4ac)) / (2a)"],
    ["E=\\frac{1}{2}mv^2", "E = 1/2 · mv²"],
    ["\\frac{10}{4}=2.5", "10/4 = 2.5"],
    ["P(A\\mid B)=\\frac{P(B\\mid A)\\,P(A)}{P(B)}", "P(A ∣ B) = (P(B ∣ A) P(A)) / (P(B))"],
    ["\\left(\\frac{a}{b}\\right)^2\\le 10^{-3}", "(a/b)² ≤ 10⁻³"],
    ["2\\log n+\\cos\\theta", "2 log n + cos θ"],
    ["\\lim_{x\\to 0}\\frac{\\sin x}{x}=1", "lim_(x → 0) (sin x) / x = 1"],
    ["A^T, 90^\\circ, x^*, x^{\\alpha}, x_{\\text{max}}", "Aᵀ, 90°, x∗, x^α, xₘₐₓ"],
    ["\\mathcal{N}(\\mu,\\sigma^2)", "N(μ,σ²)"],
    ["\\text{warm-up}\\times 2", "warm-up × 2"],
    ["\\binom{n}{k}\\equiv 1\\pmod{p}", "C(n, k) ≡ 1 (mod p)"],
    ["\\begin{bmatrix}1&2\\\\3&4\\end{bmatrix}", "[1  2; 3  4]"],
    ["\\frac{a+b}{c}^2", "((a + b) / c)²"],
    ["\\sqrt{x^2}+\\sqrt{x}^2+\\sqrt{2}y", "√(x²) + (√x)² + √2 · y"],
    ["\\log\\frac{a}{b}+2\\ln x", "log (a/b) + 2 ln x"],
    ["C=\\frac{5}{9}(F-32)", "C = 5/9 · (F - 32)"],
    ["1\\frac{1}{2}+a\\frac{b}{c}", "1 1/2 + a · b/c"],
    ["\\frac{dy}{dx}=\\frac{\\partial f}{\\partial x}+\\frac{d}{dx}g", "dy/dx = ∂f/∂x + d/dx g"],
    ["|a||b|\\cos\\theta", "|a||b| cos θ"],
    ["\\underset{x}{\\operatorname{argmin}}f(x)", "argmin_x f(x)"],
    ["\\ce{2H2 + O2 -> 2H2O}", "2H₂ + O₂ → 2H₂O"],
    ["\\sqrt{n}!", "(√n)!"],
    ["\\sum_{\\substack{i<n\\\\j<m}}a_{ij}", "∑_(i < n, j < m) aᵢⱼ"],
    ["\\underbrace{a+b}_{n}", "a + b (n)"],
    ["\\|v\\|+\\lVert v\\rVert_2", "‖v‖ + ‖v‖₂"],
    ["\\cfrac{1}{2}+\\color{red}{x}", "1/2 + x"],
    ["a\\overset{?}{=}b\\not=c, a\\not\\in B", "a =(?) b ≠ c, a ∉ B"],
    ["\\operatorname*{argmax}_x f(x)", "argmaxₓ f(x)"],
    ["A\\xrightarrow{f}B", "A →(f) B"],
    ["\\Delta x\\Delta p\\ge\\frac{\\hbar}{2}", "ΔxΔp ≥ ℏ/2"],
    ["\\nabla\\cdot E", "∇ · E"],
    ["|x|-1+|-y|", "|x| - 1 + |-y|"],
    ["\\frac{a+b}{c}\\div\\frac{d}{e+f}", "(a + b) / c ÷ (d / (e + f))"],
    ["a/\\frac{b}{c}", "a/(b/c)"],
    ["\\frac{\\partial^2 u}{\\partial x^2}+f\\circ g=0\\tag{1}", "∂²u/∂x² + f ∘ g = 0 (1)"],
    ["\\ce{SO4^2-}+25^\\circ\\text{C}", "SO₄²⁻ + 25°C"],
    ["\\frac{1}{2}+\\foo{x+y}", "\\frac{1}{2}+\\foo{x+y}"],
    ["f(x)=\\begin{cases}0&x<0\\\\1&x\\ge 0\\end{cases}", "f(x) = { 0, x < 0; 1, x ≥ 0 }"],
  ])("%s", (source, text) => {
    expect(formulaText(source)).toBe(text);
  });

  it("leaves nothing of a formula's code on the screen in two answers of a model", () => {
    const answers = [
      "The **mean** of a dataset tells you its **average value**—the value you’d get if the total were distributed equally among all data points.\n\nCalculate it by:\n\n\\[\n\\text{Mean}=\\frac{\\text{sum of all values}}{\\text{number of values}}\n\\]\n\nFor example, for `2, 4, 6`:\n\n\\[\n\\frac{2+4+6}{3}=4\n\\]\n\nSo the mean is **4**.\n",
      "The **mean** of a dataset tells you its **average value**—a measure of the dataset’s central tendency.\n\nTo calculate it:\n\n\\[\n\\text{Mean}=\\frac{\\text{sum of all values}}{\\text{number of values}}\n\\]\n\nFor example, for the dataset \\(2, 4, 6, 8\\):\n\n\\[\n\\text{Mean}=\\frac{2+4+6+8}{4}=5\n\\]\n\nSo, the dataset’s mean is **5**.\n\nThe mean is useful for summarizing data, but it can be strongly affected by **outliers**. For example, one unusually large value can pull the mean upward.\n",
    ];
    for (const answer of answers) {
      const lines = answer.split("\n");
      const shown: string[] = [];
      for (let i = 0; i < lines.length; ) {
        const block = parseBlockMathAt(lines, i);
        if (block !== null) shown.push(...block.body);
        else shown.push(withPlainFormulas(lines[i]!));
        i = block?.next ?? i + 1;
      }
      expect(shown).toContain("Mean = (sum of all values) / (number of values)");
      expect(shown.join("\n")).not.toMatch(/[\\{}]/u);
    }
    expect(withPlainFormulas("For example, for the dataset \\(2, 4, 6, 8\\):")).toBe("For example, for the dataset 2, 4, 6, 8:");
  });

  it("stays quick on a very long formula", () => {
    const long = "\\frac{a}{b}+x^2=".repeat(20_000);
    const started = performance.now();
    formulaText(long);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("\\( … \\) and \\[ … \\]", () => {
  it("reads a formula on lines of its own, with a point behind it", () => {
    expect(parseBlockMathAt(["\\[", "x=1", "\\].", "after"], 0)).toEqual({ body: ["x = 1."], next: 3 });
    expect(parseBlockMathAt(["\\[a=b\\]"], 0)).toEqual({ body: ["a = b"], next: 1 });
    expect(parseBlockMathAt(["\\[", "\\begin{aligned}", "a&=1\\\\", "b&=2", "\\end{aligned}", "\\]"], 0)).toEqual({ body: ["a = 1", "b = 2"], next: 6 });
  });

  it("shows a formula that is still arriving as far as it goes, never its code", () => {
    const whole = "\\[\n\\text{Mean}=\\frac{\\text{sum of all values}}{\\text{number of values}}\n\\]";
    for (let end = 2; end <= whole.length; end += 1) {
      const block = parseBlockMathAt(whole.slice(0, end).split("\n"), 0);
      expect({ end, code: /[\\{}]/u.test((block?.body ?? ["\\["]).join("\n")) }).toEqual({ end, code: false });
    }
  });

  it("ends at a blank line, and leaves brackets that hold no formula", () => {
    expect(parseBlockMathAt(["\\[", "x=1", "", "more text"], 0)).toBeNull();
    expect(parseBlockMathAt(["\\[1\\] the source"], 0)).toBeNull();
    expect(parseBlockMathAt(["\\[", "x=\\foo{1}", "\\]"], 0)).toBeNull();
    expect(withPlainFormulas("for \\(a, b\\) and \\(n\\)")).toBe("for a, b and n");
  });

  it("leaves inline code as it is", () => {
    for (const line of ["run `sed 's/\\(a\\)/b/'` now", "set `$HOME` and `$PATH`", "``a ` \\(b\\)`` c", "a lone ` and \\"]) {
      expect(splitInlineMath(line)).toEqual([{ kind: "text", value: line }]);
    }
  });

  it.each([
    "From $5/mo to $20/mo, saves $15.",
    "US$100 and A$20 vs 5",
    "echo $A$B and $HOME$PATH",
    "It is $5 if x is 2, and $6 else.",
    "Run sed 's/\\(a\\)/b/' on C:\\(x86\\)\\bin",
    "the pattern \\(\\d+\\) finds a number",
    "the pattern \\[a-z\\]+ finds a word",
    "see \\[1\\] and \\(optional\\)",
    "export PATH=$PATH:$HOME/bin",
    "It costs $5 to $10. In code: `cp $SRC/$DST` and `\\(x\\)`",
    "$this->name.$that->name",
    "sed 's/\\(a\\)\\(b\\)/\\2\\1/' file",
    'grep "\\(foo\\|bar\\)" x.txt',
    "the regex \\[[0-9]+\\] matches",
    "\\(\\foo{x}\\) is new",
    "find . \\( -name a -o -name b \\) -print",
    'if [ \\( "$a" = 1 \\) ]; then',
    "expr \\( 1 + 2 \\) \\* 3",
    "echo $a$b and $i:$j",
    "^[0-9]+$|^[a-z]+$",
  ])("leaves %s as it is", (line) => {
    expect(withPlainFormulas(line)).toBe(line);
  });

  it("reads a formula in a script without spaces", () => {
    expect(withPlainFormulas("函数$f(x)$的值")).toBe("函数f(x)的值");
    expect(withPlainFormulas("设$x=5$，则$x^2=25$。")).toBe("设x = 5，则x² = 25。");
    expect(withPlainFormulas("当\\(x>0\\)时，结果是：\\(a+b\\)")).toBe("当x > 0时，结果是：a + b");
    expect(withPlainFormulas("so \\( -b + 2 \\) and \\( x = 5 \\)")).toBe("so -b + 2 and x = 5");
  });

  it("reads the formula next to a price", () => {
    expect(withPlainFormulas("It costs $5 if $x=2$, US$100 else")).toBe("It costs $5 if x = 2, US$100 else");
    expect(withPlainFormulas("the $n$th value and \\(k\\)-means")).toBe("the nth value and k-means");
  });

  it("keeps a formula inside bold text in one piece", () => {
    expect(splitInlineMath("The mean is **\\(5\\)**.")).toEqual([{ kind: "text", value: "The mean is **5**." }]);
    expect(withPlainFormulas("*\\(x\\)* and _\\(y\\)_")).toBe("*x* and _y_");
    expect(splitInlineMath("**Mean** is \\(a*b\\)").map((segment) => segment.kind)).toEqual(["text", "math"]);
  });
});
