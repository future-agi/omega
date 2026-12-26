import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { normalizeDeckSpec } from "./harness-os/deliverables/deck/normalize.js";
import { deckToPptx } from "./harness-os/deliverables/deck/pptx.js";
import { createZip } from "./harness-os/deliverables/deck/zip.js";
import { normalizeSheetSpec } from "./harness-os/deliverables/sheet/normalize.js";
import { sheetToXlsx } from "./harness-os/deliverables/sheet/xlsx.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { projectToolResultForModel } from "./runtime-tool-result-screen.js";
import { LocalSandbox } from "./sandbox.js";
import type { ToolExecutionContext } from "./types.js";
import { documentProblems } from "./written-document-check.js";

const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";

type Parts = Record<string, string | undefined>;

const zip = (parts: Parts): Uint8Array =>
  createZip(
    Object.entries(parts)
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([name, text]) => ({ path: name, data: Buffer.from(text, "utf8") })),
  );
const relations = (
  rows: ReadonlyArray<readonly [string, string, string]>,
  namespace = RELS,
): string =>
  `<Relationships xmlns="${namespace}">${rows
    .map(
      ([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`,
    )
    .join("")}</Relationships>`;
const PLACE = `<a:xfrm><a:off x="1" y="1"/><a:ext cx="9" cy="9"/></a:xfrm>`;
const slide = (shapes: string): string =>
  `<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`;
const box = (text: string, place = PLACE, holder = ""): string =>
  `<p:sp><p:nvSpPr><p:nvPr>${holder}</p:nvPr></p:nvSpPr><p:spPr>${place}</p:spPr>` +
  `<p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;

const DECK: Parts = {
  "[Content_Types].xml":
    `<Types xmlns="${TYPES}"><Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
  "_rels/.rels": relations([["rId1", "officeDocument", "ppt/presentation.xml"]]),
  "ppt/presentation.xml":
    `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldMasterIdLst><p:sldMasterId id="1" r:id="rId9"/></p:sldMasterIdLst>` +
    `<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
  "ppt/_rels/presentation.xml.rels": relations([
    ["rId1", "slide", "slides/slide1.xml"],
    ["rId2", "slide", "slides/slide2.xml"],
    ["rId9", "slideMaster", "slideMasters/slideMaster1.xml"],
  ]),
  "ppt/slideMasters/slideMaster1.xml": `<p:sldMaster xmlns:p="${P}"/>`,
  "ppt/slides/slide1.xml": slide(box("What to pack", "", '<p:ph type="title"/>')),
  "ppt/slides/slide2.xml": slide(box("Songs &amp; food")),
};
const WORD: Parts = {
  "[Content_Types].xml": `<Types xmlns="${TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  "_rels/.rels": relations([["rId1", "officeDocument", "word/document.xml"]]),
  "word/document.xml": `<w:document xmlns:w="urn:w" xmlns:r="${R}"><w:body/></w:document>`,
};

const problems = (name: string, parts: Parts): string =>
  documentProblems(zip(parts), name).join("; ");

describe("documentProblems", () => {
  it("finds nothing in files that are right", () => {
    expect(problems("deck.pptx", DECK)).toBe("");
    expect(problems("letter.docx", WORD)).toBe("");
    expect(problems("all.zip", { "a.txt": "a" })).toBe("");
    expect(documentProblems(Buffer.from("%PDF-1.4\n1 0 obj\nendobj\n%%EOF\n"), "a.pdf")).toEqual(
      [],
    );
    const deck = normalizeDeckSpec({
      title: "Songs",
      slides: [
        { layout: "title", title: "Songs" },
        { layout: "statement", title: "Food" },
      ],
    });
    expect(documentProblems(deckToPptx(deck), "deck.pptx")).toEqual([]);
    const sheet = normalizeSheetSpec({
      title: "Costs",
      sheets: [{ name: "Costs", columns: [{ key: "a", label: "A" }], rows: [{ a: 1 }] }],
    });
    expect(documentProblems(sheetToXlsx(sheet), "costs.xlsx")).toEqual([]);
    // Another part's case, a target that an Office program leaves as NULL, and a link to the web.
    expect(
      problems("deck.pptx", {
        ...DECK,
        "ppt/slides/_rels/slide2.xml.rels":
          `<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${R}/image" Target="NULL"/>` +
          `<Relationship Id="rId2" Type="${R}/slideLayout" Target="../SlideMasters/slidemaster1.xml"/>` +
          `<Relationship Id="rId3" Type="${R}/hyperlink" Target="https://example.org/" TargetMode="External"/></Relationships>`,
      }),
    ).toBe("");
  });

  it.each<[string, string, Parts, string]>([
    [
      "relations in the wrong namespace",
      "deck.pptx",
      {
        "ppt/_rels/presentation.xml.rels": DECK["ppt/_rels/presentation.xml.rels"]!.replace(
          RELS,
          R,
        ),
      },
      "the root of ppt/_rels/presentation.xml.rels has the wrong namespace",
    ],
    [
      "a slide that is not in the package",
      "deck.pptx",
      { "ppt/slides/slide2.xml": undefined },
      "ppt/_rels/presentation.xml.rels points to ppt/slides/slide2.xml (rId2), which is not in the package",
    ],
    [
      "text boxes without a place",
      "deck.pptx",
      { "ppt/slides/slide2.xml": slide(box("Songs", "") + box("Food", "")) },
      "slide 2 has 2 text boxes without a position and size",
    ],
    [
      "no master and no layout",
      "deck.pptx",
      {
        "ppt/_rels/presentation.xml.rels": relations([["rId1", "slide", "slides/slide1.xml"]]),
        "ppt/presentation.xml": `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      },
      "the deck has no slide master",
    ],
    [
      "no slide",
      "deck.pptx",
      { "ppt/presentation.xml": `<p:presentation xmlns:p="${P}"/>` },
      "ppt/presentation.xml lists no slide",
    ],
    [
      "only empty slides",
      "deck.pptx",
      {
        "ppt/slides/slide1.xml": slide(""),
        "ppt/slides/slide2.xml": slide(box("", "", "<p:ph/>")),
      },
      "all 2 slides are empty",
    ],
    [
      "a bare ampersand",
      "deck.pptx",
      { "ppt/slides/slide2.xml": slide(box("R&D")) },
      "ppt/slides/slide2.xml: malformed XML entity reference",
    ],
    [
      "no main relation",
      "letter.docx",
      { "_rels/.rels": relations([]) },
      "no officeDocument relation",
    ],
    [
      "no table of types",
      "letter.docx",
      { "[Content_Types].xml": undefined },
      "the package has no [Content_Types].xml",
    ],
    [
      "an undeclared relation",
      "letter.docx",
      {
        "word/document.xml": `<w:document xmlns:w="urn:w" xmlns:r="${R}"><w:hyperlink r:id="rId7"/></w:document>`,
      },
      "word/document.xml uses rId7, which word/_rels/document.xml.rels does not declare",
    ],
    [
      "another kind of document",
      "letter.xlsx",
      {},
      "does not declare the main part of a .xlsx file",
    ],
  ])("names %s", (_, name, change, problem) => {
    expect(problems(name, { ...(name === "deck.pptx" ? DECK : WORD), ...change })).toContain(
      problem,
    );
  });

  it("names a file that is damaged or is something else", () => {
    const whole = Buffer.from(zip(DECK));
    expect(documentProblems(whole.subarray(0, whole.length / 2), "deck.pptx").join()).toEqual(
      "the end of the ZIP package is missing, so it was cut off",
    );
    const damaged = Buffer.from(whole);
    damaged.write("X", whole.indexOf("What to pack"));
    expect(documentProblems(damaged, "deck.pptx").join()).toContain("CRC-32");
    expect(documentProblems(damaged, "deck.zip").join()).toContain("CRC-32");
    expect(documentProblems(Buffer.from("<html>"), "a.docx")).toEqual([
      "it is not a ZIP package, which every .docx file is",
    ]);
    expect(documentProblems(Buffer.alloc(0), "a.pdf")).toEqual(["the file is empty"]);
    expect(documentProblems(Buffer.from("%PDF-1.4\n1 0 obj"), "a.pdf").join()).toContain("cut off");
  });

  it("says nothing about a right file that this reader does not open", () => {
    // Bytes behind the end of the package, or in front of it: PowerPoint files on the web have such an end.
    const whole = Buffer.from(zip(DECK));
    for (const name of ["deck.pptx", "deck.zip"]) {
      expect(documentProblems(Buffer.concat([whole, Buffer.from("\n")]), name), name).toEqual([]);
      expect(
        documentProblems(Buffer.concat([Buffer.from("#!/bin/sh\n"), whole]), name),
        name,
      ).toEqual([]);
    }
    const pdf = Buffer.from(`%PDF-1.4\nstartxref\n9\n%%EOF\n${"<!-- cache -->".repeat(400)}`);
    expect(documentProblems(pdf, "a.pdf")).toEqual([]);
    expect(documentProblems(Buffer.concat([Buffer.alloc(2_000, " "), pdf]), "a.pdf")).toEqual([]);
    // XML names in another alphabet.
    for (const part of ["<Prüfung><Straße/></Prüfung>", '<a größe="1"/>']) {
      expect(problems("letter.docx", { ...WORD, "customXml/item1.xml": part }), part).toBe("");
    }
    expect(problems("letter.docx", { ...WORD, "customXml/item1.xml": "<a><1/></a>" })).toContain(
      "invalid XML element name",
    );
  });

  it("does not call a slide empty that shows the text of its layout or master", () => {
    const deck = (behind: Parts): string =>
      problems("deck.pptx", {
        ...DECK,
        "ppt/slides/slide1.xml": slide(""),
        "ppt/slides/slide2.xml": slide(""),
        "ppt/slides/_rels/slide1.xml.rels": relations([
          ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
        ]),
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels": relations([
          ["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"],
        ]),
        "ppt/slideLayouts/slideLayout1.xml": slide(box("Click to edit", "", "<p:ph/>")),
        ...behind,
      });
    expect(deck({})).toBe("all 2 slides are empty");
    expect(deck({ "ppt/slideLayouts/slideLayout1.xml": slide(box("Songs")) })).toBe("");
    expect(deck({ "ppt/slideMasters/slideMaster1.xml": slide(box("Songs")) })).toBe("");
  });

  it("says nothing about what it does not know", () => {
    expect(documentProblems(Buffer.from("d0cf11e0a1b11ae1", "hex"), "locked.docx")).toEqual([]);
    expect(documentProblems(Buffer.from("<html>"), "page.html")).toEqual([]);
    // A relations part that this reader stops at declares things it did not see.
    const odd = relations([
      ["rId1", "slide", "slides/slide1.xml"],
      ["rId2", "slide", "slides/my%20slide.xml"],
    ]);
    expect(problems("deck.pptx", { ...DECK, "ppt/_rels/presentation.xml.rels": odd })).toBe("");
    const upper = Object.fromEntries(
      Object.entries(DECK).map(([name, text]) => [name.replace("ppt/_rels", "PPT/_rels"), text]),
    );
    expect(problems("deck.pptx", upper)).toBe("");
    // `zip` writing to a pipe adds ZIP64 records in front of the end record, which this reader does not know.
    const whole = Buffer.from(zip(DECK));
    const end = whole.length - 22;
    const piped = Buffer.concat([whole.subarray(0, end), Buffer.alloc(76), whole.subarray(end)]);
    expect(documentProblems(piped, "deck.pptx")).toEqual([]);
    const encrypted = Buffer.from(zip(DECK));
    for (const signature of ["PK\u0003\u0004", "PK\u0001\u0002"]) {
      const flags = signature === "PK\u0003\u0004" ? 6 : 8;
      for (
        let at = encrypted.indexOf(signature);
        at >= 0;
        at = encrypted.indexOf(signature, at + 1)
      )
        encrypted[at + flags]! |= 1;
    }
    expect(documentProblems(encrypted, "deck.pptx")).toEqual([]);
  });
});

describe("a document that a tool wrote", () => {
  let root = "";
  let context: ToolExecutionContext;
  const run = async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const tool = [
      ...createBaselineBashTools({ loginShell: false }),
      ...createCorePersonalTools({ permissionEnforcement: false }),
    ].find((candidate) => candidate.name === name)!;
    return (await tool.execute(input as never, context)) as Record<string, unknown>;
  };
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "omega-written-document-"));
    context = { sandbox: new LocalSandbox(root) } as unknown as ToolExecutionContext;
    await mkdir(path.join(root, "made", "my decks"), { recursive: true });
    await mkdir(path.join(root, ".src"));
    await writeFile(
      path.join(root, ".src", "bad"),
      zip({ ...DECK, "ppt/slides/slide2.xml": undefined }),
    );
    await writeFile(path.join(root, ".src", "good"), zip(DECK));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "reaches the model with the command that made it",
    async () => {
      // The name is not in the command: a script knows it.
      await writeFile(path.join(root, "make.sh"), 'cp .src/bad deck."$1"\n');
      const result = await run("shell", { command: "sh make.sh pptx; echo done" });
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "done\n",
        brokenDocument: { status: "broken-document", files: ["deck.pptx"] },
      });
      const shell = createBaselineBashTools().find((tool) => tool.name === "shell")!;
      const text = projectToolResultForModel(shell, result as never, {
        rawStringToolResults: true,
      }).value;
      expect(text).toContain("[broken document]\n");
      expect(text).toContain("points to ppt/slides/slide2.xml (rId2), which is not in the package");
      // Nothing is said again about a file that the next command did not touch.
      await utimes(
        path.join(root, "deck.pptx"),
        new Date(Date.now() - 5_000),
        new Date(Date.now() - 5_000),
      );
      expect(await run("shell", { command: "ls deck.pptx" })).not.toHaveProperty("brokenDocument");
    },
  );

  it.skipIf(process.platform === "win32")(
    "is found in a folder that the command or its output names",
    async () => {
      for (const command of [
        "cp .src/bad 'made/my decks/one.pptx'",
        "cd made && cp ../.src/bad two.pptx",
        "cp .src/bad made/three.zip; cp .src/bad made/three.pptx; echo saved made/three.pptx",
      ]) {
        expect(await run("shell", { command }), command).toHaveProperty("brokenDocument");
      }
      expect(
        await run("terminal_exec", { command: "cp", args: [".src/bad", "made/four.pptx"] }),
      ).toHaveProperty("brokenDocument");
      expect(
        await run("file_write", { path: "five.docx", content: "Dear Mr Osei" }),
      ).toHaveProperty("brokenDocument");
      expect(
        await run("file_write", {
          path: "six.pptx",
          encoding: "base64",
          content: Buffer.from("no").toString("base64"),
        }),
      ).toHaveProperty("brokenDocument");
    },
  );

  it.skipIf(process.platform === "win32")(
    "waits with a file that a background command is still writing",
    async () => {
      const half = Buffer.from(zip(DECK)).subarray(0, 200);
      await writeFile(path.join(root, ".src", "half"), half);
      const write = "cp .src/half late.pptx";
      expect(await run("shell", { command: `${write} & sleep 0.2` })).not.toHaveProperty(
        "brokenDocument",
      );
      expect(await run("shell", { command: `${write} 2>&1 && sleep 0.2` })).toHaveProperty(
        "brokenDocument",
      );
      // What is there and wrong is named all the same.
      expect(await run("shell", { command: "cp .src/bad late.pptx & sleep 0.2" })).toHaveProperty(
        "brokenDocument",
      );
    },
  );

  it.skipIf(process.platform === "win32")("changes no result when it is right", async () => {
    const good = Buffer.from(zip(DECK)).toString("base64");
    for (const [tool, input] of [
      ["shell", { command: "cp .src/good made/right.pptx" }],
      ["terminal_exec", { command: "cp", args: [".src/good", "right.pptx"] }],
      ["file_write", { path: "right2.pptx", encoding: "base64", content: good }],
      ["file_write", { path: "notes.md", content: "R&D" }],
    ] as const) {
      expect(await run(tool, input), tool).not.toHaveProperty("brokenDocument");
    }
  });
});
