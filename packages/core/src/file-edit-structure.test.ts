import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import {
  applyFileEdits,
  applyFileEditsForReview,
  type FileEditRequest,
} from "./file-edit-apply.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const updated = (raw: string, edits: readonly FileEditRequest[]): string => {
  const outcome = applyFileEdits(raw, edits);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.updated;
};
const refused = (raw: string, edits: readonly FileEditRequest[]): string => {
  const outcome = applyFileEdits(raw, edits);
  if (outcome.ok) throw new Error(`expected a refusal, got ${JSON.stringify(outcome.updated)}`);
  return outcome.error;
};
const text = (...lines: string[]): string => `${lines.join("\n")}\n`;

describe("an edit whose indentation differs from the file's", () => {
  it("is refused when the file nests its lines differently, and shows how", () => {
    const raw = text("if ready:", "    start()", "stop()");
    const error = refused(raw, [
      {
        oldString: text("if ready:", "    start()", "    stop()"),
        newString: text("if ready:", "    start()", "    log()", "    stop()"),
      },
    ]);
    expect(error).toContain("at line 1, but the file nests them differently");
    expect(error).toContain("3| stop()");
  });

  it("is refused when the patch lost the depth of a block", () => {
    const raw = text("def load(self):", "\tif cached:", "\t\treturn 1");
    expect(
      refused(raw, [{ oldString: "if cached:\nreturn 1", newString: "if cached:\nreturn 2" }]),
    ).toContain("nests them differently");
  });

  it("comes out in tabs in a file with tabs, at every depth", () => {
    const raw = text("class A:", "\tdef f(self):", "\t\tif x:", "\t\t\treturn 1");
    expect(
      updated(raw, [
        {
          oldString: text("    def f(self):", "        if x:", "            return 1"),
          newString: text(
            "    def f(self):",
            "        if x:",
            "            for y in z:",
            "                use(y)",
            "        return 3",
          ),
        },
      ]),
    ).toBe(
      text(
        "class A:",
        "\tdef f(self):",
        "\t\tif x:",
        "\t\t\tfor y in z:",
        "\t\t\t\tuse(y)",
        "\t\treturn 3",
      ),
    );
  });

  it("comes out in spaces in a file with spaces when the patch has tabs", () => {
    const raw = text("{", "  a: {", "    b: 1,", "  },", "}");
    expect(
      updated(raw, [
        {
          oldString: "\ta: {\n\t\tb: 1,\n\t},",
          newString: "\ta: {\n\t\tb: 1,\n\t\tc: {\n\t\t\td: 2,\n\t\t},\n\t},",
        },
      ]),
    ).toBe(text("{", "  a: {", "    b: 1,", "    c: {", "      d: 2,", "    },", "  },", "}"));
  });

  it("follows the step of the file when the patch uses another one", () => {
    const raw = text("function f() {", "    if (a) {", "        b();", "    }", "}");
    expect(
      updated(raw, [
        {
          oldString: "  if (a) {\n    b();\n  }",
          newString: "  if (a) {\n    b();\n    if (c) {\n      d();\n    }\n  }",
        },
      ]),
    ).toBe(
      text(
        "function f() {",
        "    if (a) {",
        "        b();",
        "        if (c) {",
        "            d();",
        "        }",
        "    }",
        "}",
      ),
    );
  });

  it("puts a line at a shallower depth than any matched one", () => {
    const raw = text("class A {", "  run() {", "    go(); ", "  }", "}");
    expect(
      updated(raw, [
        {
          oldString: "        go();\n      }",
          newString: "        go();\n      }\n\n      stop() {}",
        },
      ]),
    ).toBe(text("class A {", "  run() {", "    go();", "  }", "", "  stop() {}", "}"));
    expect(
      refused(text("a:", "  b: 1 "), [
        { oldString: "        b: 1", newString: "        b: 1\nc: 2" },
      ]),
    ).toContain("no certain place");
  });

  it("moves no other line when only the first one lost its indentation", () => {
    const raw = text("class A:", "    def f(self):  ", "        return 1");
    expect(
      updated(raw, [
        {
          oldString: "def f(self):\n        return 1",
          newString: "def f(self):\n        x = 2\n        return x",
        },
      ]),
    ).toBe(text("class A:", "    def f(self):", "        x = 2", "        return x"));
    expect(
      updated(raw, [
        {
          oldString: "def f(self):\n        return 1",
          newString:
            "\ndef f(self):\n        return 1\n\ndef g(self):\n        if x:\n            y()",
        },
      ]),
    ).toBe(
      text(
        "class A:",
        "",
        "    def f(self):",
        "        return 1",
        "",
        "    def g(self):",
        "        if x:",
        "            y()",
      ),
    );
  });

  it("is left alone when it is already the file's, and refused when nothing tells whose it is", () => {
    const raw = text("class A:", "  def f(self):", "    return 1");
    const oldString = "    def f(self):\n        return 1";
    expect(
      updated(raw, [{ oldString, newString: "  def f(self):\n    log()\n    return 1" }]),
    ).toBe(text("class A:", "  def f(self):", "    log()", "    return 1"));
    expect(refused(raw, [{ oldString, newString: "  def g(self):\n    return 2" }])).toContain(
      "no certain place",
    );
  });

  it("keeps empty lines empty and leaves text inside a line alone", () => {
    const raw = text("\tcall(1,  2)", "\tend()");
    expect(
      updated(raw, [
        { oldString: "  call(1,  2)\n  end()", newString: "  call(1,  3)\n\n  end()" },
      ]),
    ).toBe(text("\tcall(1,  3)", "", "\tend()"));
  });

  it("is refused for every place of replaceAll when one of them is nested differently", () => {
    const raw = text("\tif a:", "\t\tgo()", "if a:", "go()");
    const edit = {
      oldString: "  if a:\n    go()",
      newString: "  if a:\n    run()",
      replaceAll: true,
    };
    expect(refused(raw, [edit])).toContain("at line 3");
  });
});

describe("placing a block at another indentation", () => {
  // A tree of blocks is written out in one style, patched in another, and must come back as if it had been written
  // out changed: the reference never looks at the code under test.
  interface Style {
    readonly step: string;
    readonly start: number;
  }
  const STYLES: readonly Style[] = [" ", "  ", "    ", "\t"].flatMap((step) =>
    [0, 1, 2].map((start) => ({ step: step === " " ? "   " : step, start })),
  );
  let seed = 7;
  const random = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((seed / 2 ** 31) * below);
  };
  const write = (block: ReadonlyArray<readonly [number, string]>, { step, start }: Style): string =>
    block.map(([depth, line]) => `${step.repeat(start + depth)}${line}`).join("\n");

  /** Each line with its depth, counted as Python does: by the lines above it that it is indented under. */
  const nesting = (body: string): ReadonlyArray<readonly [number, string]> => {
    const above: number[] = [];
    return body.split("\n").map((line) => {
      const width = line.replaceAll("\t", " ".repeat(8)).search(/\S|$/u);
      while (above.length > 0 && (above.at(-1) ?? 0) >= width) above.pop();
      above.push(width);
      return [above.length, line.trim()];
    });
  };

  it("gives what the file's own style would give, or refuses, in 4,000 random cases", () => {
    let applied = 0;
    for (let round = 0; round < 4_000; round += 1) {
      const file = STYLES[random(STYLES.length)]!;
      const patch = STYLES[random(STYLES.length)]!;
      const block: Array<readonly [number, string]> = [[0, `head${round} {`]];
      for (let index = 0; index < 2 + random(6); index += 1) {
        const depth = block.at(-1)![0];
        block.push([Math.max(0, Math.min(depth + 1, random(depth + 2))), `line${round}_${index}`]);
      }
      const after = [...block];
      const at = 1 + random(block.length - 1);
      after.splice(at, random(2), [Math.min(after[at - 1]![0] + 1, random(4)), `new${round}`]);
      const around = (inner: string) => `first\n${inner}\nlast\n`;
      const outcome = applyFileEdits(around(write(block, file)), [
        { oldString: write(block, patch), newString: write(after, patch) },
      ]);
      if (!outcome.ok) {
        expect(outcome.error).toMatch(/no certain place/u);
        continue;
      }
      applied += 1;
      const wanted = around(write(after, file));
      // A flat block does not show how far the file indents, so there only the nesting is certain.
      if (new Set(block.map(([depth]) => depth)).size > 1) expect(outcome.updated).toBe(wanted);
      else expect(nesting(outcome.updated)).toEqual(nesting(wanted));
    }
    // Refusing everything would pass the check above.
    expect(applied).toBeGreaterThan(3_900);
  }, 30_000);

  it("gives the same answer every time", () => {
    const raw = text("\ta {", "\t\tb", "\t}");
    const edits = [{ oldString: "  a {\n    b\n  }", newString: "  a {\n    b\n    c\n  }" }];
    const first = JSON.stringify(applyFileEdits(raw, edits));
    for (let round = 0; round < 50; round += 1)
      expect(JSON.stringify(applyFileEdits(raw, edits))).toBe(first);
  });
});

describe("a refused batch", () => {
  const raw = text("def load():", "    x = 1", "", "def save():", "    x = 1", "", "x = 1");

  it("names every edit that cannot be applied, in one answer", () => {
    const error = refused(raw, [
      { oldString: "def load():", newString: "def read():" },
      { oldString: "x = 1", newString: "x = 2" },
      { oldString: "absent_one()", newString: "" },
      { oldString: "absent_two()", newString: "" },
    ]);
    expect(error).toContain("edit 2: oldString matches 3 times (lines 2, 5, 7)");
    expect(error).toContain("edit 3: oldString not found");
    expect(error).toContain("edit 4: oldString not found");
    expect(error).not.toContain("edit 1:");
    expect(error).toContain("the file is unchanged");
  });

  it("says what tells the places of an ambiguous edit apart", () => {
    const error = refused(raw, [{ oldString: "x = 1", newString: "x = 2" }]);
    expect(error).toContain('line 2, inside "def load():"');
    expect(error).toContain('line 5, inside "def save():"');
    expect(error).toContain('line 7, below "x = 1"');
  });

  it("is refused for two places that match only without indentation, too", () => {
    expect(
      refused(text("\ta()", "\tb()", "c()", "\ta()", "\tb()"), [
        { oldString: " a()\n b()", newString: " z()" },
      ]),
    ).toContain("matches 2 times (lines 1, 4)");
  });

  it("shows no text of the file in the literal part of a review", () => {
    const { display } = applyFileEditsForReview(raw, [{ oldString: "x = 1", newString: "x = 2" }]);
    if (display.status !== "complete") throw new Error(display.status);
    const literal = display.document.rows[0]?.parts
      .map((part) => (part.kind === "literal" ? part.text : ""))
      .join("");
    expect(literal).toContain("matches 3 times");
    expect(literal).not.toContain("def load");
  });
});

describe("edit_file on a real folder", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const folder = () => {
    const outer = mkdtempSync(path.join(tmpdir(), "omega-edit-"));
    roots.push(outer);
    const root = path.join(outer, "work");
    mkdirSync(root);
    writeFileSync(path.join(outer, "secret.txt"), "keep\n");
    const tool = (multiFilePatch = false) =>
      createBaselineBashTools({ permissionEnforcement: false, multiFilePatch }).find(
        ({ name }) => name === "edit_file",
      )!;
    const context = {
      sandbox: new LocalSandbox(root),
      runId: "run",
      agentId: "agent",
    } as unknown as ToolExecutionContext;
    return {
      root,
      outer,
      edit: async (input: JsonObject) => (await tool().execute(input, context)) as JsonObject,
      patch: async (operations: JsonObject[]) =>
        (await tool(true).execute({ operations } as unknown as JsonObject, context)) as JsonObject,
    };
  };

  it("changes no byte and no time of the file when one of several edits fails", async () => {
    const { root, edit } = folder();
    const file = path.join(root, "a.py");
    writeFileSync(file, "a = 1\nb = 2\n");
    const before = statSync(file, { bigint: true });
    const result = await edit({
      path: "a.py",
      edits: [
        { oldString: "a = 1", newString: "a = 3" },
        { oldString: "zz", newString: "y" },
      ],
    });
    expect(result.ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("a = 1\nb = 2\n");
    expect(statSync(file, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
  });

  it.each(["../secret.txt", "sub/../../secret.txt", "link.txt", "linked/secret.txt", "/ABSOLUTE"])(
    "does not leave the workspace through %s",
    async (target) => {
      const { root, outer, edit, patch } = folder();
      symlinkSync(path.join(outer, "secret.txt"), path.join(root, "link.txt"));
      symlinkSync(outer, path.join(root, "linked"));
      const file = target === "/ABSOLUTE" ? path.join(outer, "secret.txt") : target;
      const change = { oldString: "keep", newString: "gone" };
      const attempts = [
        () => edit({ path: file, ...change }),
        () => patch([{ operation: "update", path: file, ...change }]),
      ];
      for (const attempt of attempts) {
        const outcome = await attempt().then(
          (result) => result.ok,
          () => false,
        );
        expect(outcome).toBe(false);
      }
      expect(readFileSync(path.join(outer, "secret.txt"), "utf8")).toBe("keep\n");
    },
  );

  it("says what an edit broke, only when it broke something, and still writes it", async () => {
    const { root, edit } = folder();
    writeFileSync(path.join(root, "a.ts"), "function f() {\n  return 1;\n}\n");
    const good = await edit({ path: "a.ts", oldString: "return 1;", newString: "return 2;" });
    expect(good).toMatchObject({ ok: true });
    expect(good).not.toHaveProperty("syntaxWarning");
    const bad = await edit({
      path: "a.ts",
      oldString: "  return 2;\n}",
      newString: "  if (x) {\n  return 2;\n}",
    });
    expect(bad).toMatchObject({
      ok: true,
      syntaxWarning: { line: 1, message: '"{" opened here is never closed' },
    });
    expect(readFileSync(path.join(root, "a.ts"), "utf8")).toContain("if (x) {");
  });

  it("leaves the look at an edit to the host's own checker", async () => {
    const { root } = folder();
    writeFileSync(path.join(root, "a.json"), "{}\n");
    const [tool] = createBaselineBashTools({
      permissionEnforcement: false,
      editDiagnostics: async () => [],
    }).filter(({ name }) => name === "edit_file");
    const context = { sandbox: new LocalSandbox(root) } as unknown as ToolExecutionContext;
    const result = (await tool!.execute(
      { path: "a.json", oldString: "{}", newString: "{" },
      context,
    )) as JsonObject;
    expect(result).toHaveProperty("editDiagnostics");
    expect(result).not.toHaveProperty("syntaxWarning");
  });

  it("names each file of a patch that it broke", async () => {
    const { root, patch } = folder();
    writeFileSync(path.join(root, "a.json"), '{"a": 1}\n');
    const result = await patch([
      { operation: "update", path: "a.json", oldString: "1}", newString: "1,}" },
      { operation: "create", path: "b.py", newString: "if x:\npass\n" },
      { operation: "create", path: "c.py", newString: "if x:\n    pass\n" },
    ]);
    expect(result).toMatchObject({
      ok: true,
      syntaxWarnings: [
        { path: "a.json", line: 1 },
        { path: "b.py", line: 2 },
      ],
    });
  });
});
