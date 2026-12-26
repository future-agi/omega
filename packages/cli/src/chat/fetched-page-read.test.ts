/** Searching a page that `web_fetch` kept is no reading of the person's things; every other file is, also one that was moved there. */
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolCall } from "@omega/core";
import { cardFactsMiddleware } from "./card-facts.js";
import { createUntrustedTurnReadTracker } from "./approval-gate.js";
import { readsFetchedPage } from "./fetched-page-read.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

const HTML =
  "<html><body>The laptop weighs 1 kg. <a href='https://user:pass@shop.example/x'>shop</a></body></html>";
const sum = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");
const KEPT = `.omega-artifacts/web-fetch/${sum(HTML)}.html`;
let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-fetched-page-")));
  mkdirSync(path.join(root, ".omega-artifacts/web-fetch"), { recursive: true });
  writeFileSync(path.join(root, KEPT), HTML);
  writeFileSync(path.join(root, "notes.txt"), "the plan is to buy a house");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const call = (name: string, args: Readonly<Record<string, unknown>>): ToolCall =>
  ({ id: "c", name, arguments: args }) as unknown as ToolCall;
const reads = (name: string, file: unknown, more = {}): boolean =>
  readsFetchedPage(call(name, { path: file, pattern: "x" }), root, { env: {}, ...more });
const put = (name: string, content: string | Buffer): string => {
  writeFileSync(path.join(root, ".omega-artifacts/web-fetch", name), content);
  return `.omega-artifacts/web-fetch/${name}`;
};

it.each(["file_read", "grep", "file_search", "extract_pdf", "view_image"])(
  "%s of one kept page",
  (name) => {
    expect(reads(name, KEPT)).toBe(true);
    expect(reads(name, path.join(root, KEPT))).toBe(true);
    expect(reads(name, `./${KEPT}`)).toBe(true);
    const pdf = Buffer.from([1, 2, 3, 250, 0, 9]);
    expect(reads(name, put(`${sum(pdf)}.pdf.base64`, pdf.toString("base64")))).toBe(true);
  },
);

it("every other file and folder is read as before", () => {
  const link = path.join(root, ".omega-artifacts/web-fetch", `${sum("a")}.txt`);
  symlinkSync(path.join(root, "notes.txt"), link);
  linkSync(
    path.join(root, "notes.txt"),
    path.join(root, ".omega-artifacts/web-fetch", `${sum("b")}.txt`),
  );
  symlinkSync(path.join(root, ".omega-artifacts"), path.join(root, "pages"));
  mkdirSync(path.join(root, "sub"));
  writeFileSync(path.join(root, "sub", `${sum(HTML)}.html`), HTML);
  for (const file of [
    "notes.txt",
    ".omega-artifacts/web-fetch",
    ".omega-artifacts",
    "sub",
    ".",
    undefined,
    "",
    link,
    `.omega-artifacts/web-fetch/${sum("b")}.txt`,
    put(`${sum(HTML).replace(/^./u, "0")}.html`, HTML),
    put(`${sum("the plan")}.html`, "the plan is to buy a house"),
    put("notes.html", HTML),
    `sub/${sum(HTML)}.html`,
    "missing.txt",
  ])
    expect(reads("grep", file), String(file)).toBe(false);
});

it("no other tool, and nothing where a setting opens the person's own network to web pages", () => {
  for (const name of ["shell", "terminal_exec", "find_files", "file_move"])
    expect(reads(name, KEPT)).toBe(false);
  expect(reads("grep", KEPT, { allowCidrs: ["10.0.0.0/8"] })).toBe(false);
  expect(reads("grep", KEPT, { env: { OMEGA_WEB_FETCH_ALLOW_CIDRS: "10.0.0.0/8" } })).toBe(false);
});

describe("a search in more than one file", () => {
  const FOLDER = ".omega-artifacts/web-fetch";
  const grep = (matches: string, more: Readonly<Record<string, unknown>> = {}): boolean =>
    readsFetchedPage(
      call("grep", { path: FOLDER, pattern: "x", ...more }),
      root,
      { env: {} },
      { matches },
    );

  it("of the folder of the kept pages", () => {
    const other = put(`${sum("two")}.txt`, "two");
    expect(reads("grep", FOLDER)).toBe(true);
    expect(grep(`${KEPT}:1:The laptop\n${KEPT}-2-weighs\n--\n${other}:1:two\n`)).toBe(true);
    expect(grep("")).toBe(true);
    const at = (name: string, args: object, result: object): boolean =>
      readsFetchedPage(call(name, args as never), root, { env: {} }, result);
    expect(
      at(
        "file_search",
        { path: FOLDER, query: "x" },
        { matches: [{ path: KEPT, line: 1, text: "x" }] },
      ),
    ).toBe(true);
    expect(at("find_files", { path: FOLDER, name: "*" }, { paths: [KEPT, other] })).toBe(true);
    expect(
      at("file_list", { path: FOLDER }, { entries: [path.basename(KEPT), path.basename(other)] }),
    ).toBe(true);
  });

  it("of the whole project, when every hit is in a kept page", () => {
    expect(grep(`./${KEPT}:1:x`, { path: "." })).toBe(true);
    expect(grep(`${KEPT}:1:x`, { path: undefined, glob: `${FOLDER}/*.html` })).toBe(true);
    expect(grep(`${path.join(root, KEPT)}:1:x`, { path: root })).toBe(true);
    expect(grep("", { path: "." })).toBe(false);
    expect(grep(`${KEPT}:1:x\nnotes.txt:1:the plan`, { path: "." })).toBe(false);
    expect(grep(`notes.txt:1:${KEPT}:1:the plan`, { path: "." })).toBe(false);
    expect(grep(`the plan\n${KEPT}:1:x`, { path: "." })).toBe(false);
    for (const line of [
      `notes.txt:1:see src/../${KEPT}: the plan`,
      `notes.txt:1:/../${KEPT}`,
      `${KEPT}-notes/plan.txt:1:the plan`,
      `${KEPT}-1x/plan.txt:1:the plan`,
      "[Omega masked the plan] in this result before you saw it",
    ])
      expect(grep(`${KEPT}:1:x\n${line}`, { path: "." }), line).toBe(false);
  });

  it("with secrets masked, lines around a hit, and the rest cut off", () => {
    const masked =
      "[Omega masked 1 secret (basic-auth-url) in this result before you saw it; its value was not available to you.]";
    const hits = `${masked}\n${KEPT}-1-<html>\n${KEPT}:2:x\n--\n${KEPT}:9:y\n…[truncated 47793 chars]`;
    expect(grep(hits)).toBe(true);
    expect(grep(hits, { path: "." })).toBe(true);
    expect(grep(`${masked}\nnotes.txt:1:the plan`, { path: "." })).toBe(false);
    expect(grep(masked, { path: "." })).toBe(false);
  });

  it("not when something else lies in that folder and is among the hits, or none is", () => {
    const moved = put("notes.html", "the plan");
    expect(reads("grep", FOLDER)).toBe(false);
    expect(grep(`${KEPT}:1:x`)).toBe(true);
    expect(grep(`${KEPT}:1:x\n${moved}:1:the plan`)).toBe(false);
    expect(grep("")).toBe(false);
    expect(grep(`${put(`${sum("other")}.html`, "the plan")}:1:the plan`)).toBe(false);
    expect(
      readsFetchedPage(
        call("file_list", { path: FOLDER }),
        root,
        { env: {} },
        { entries: ["notes.html"] },
      ),
    ).toBe(false);
  });

  it("a page that is not there says nothing, and one that was changed is none", () => {
    expect(reads("grep", `${FOLDER}/${sum("missing")}.html`)).toBe(true);
    expect(reads("grep", KEPT)).toBe(true);
    writeFileSync(path.join(root, KEPT), "the plan");
    expect(reads("grep", KEPT)).toBe(false);
  });
});

it("a call that did not run has read nothing; one that failed has", async () => {
  const answers = new SessionToolApprovals();
  const { afterTool } = cardFactsMiddleware(
    () => answers.facts,
    () => true,
  );
  const after = (more: object): unknown =>
    afterTool!(
      { id: "c", name: "grep", ok: false, content: null, ...more } as never,
      { call: call("grep", {}) } as never,
    );
  await after({ error: "Invalid input for grep: input.pattern is required." });
  await after({ error: "Declined", metadata: { approval: { required: true, approved: false } } });
  expect(answers.facts.hasRead).toBe(false);
  await after({ error: "the plan could not be read" });
  expect(answers.facts.hasRead).toBe(true);
});

it("the answer for web pages goes on after such a search, and ends with any other read", async () => {
  const answers = new SessionToolApprovals();
  const standing = { trustedFolder: true, fenced: true };
  answers.pagesOnCard(standing, true)();
  const { afterTool } = cardFactsMiddleware(
    () => answers.facts,
    () => true,
    () => false,
    (one) => readsFetchedPage(one, root, { env: {} }),
  );
  const after = (file: string): unknown => {
    const one = call("grep", { path: file, pattern: "x" });
    return afterTool!(
      { id: "c", name: "grep", ok: true, content: { matches: HTML } } as never,
      { call: one } as never,
    );
  };
  await after(KEPT);
  expect(answers.facts.hasRead).toBe(false);
  expect(answers.allowsMadeUpPages(standing)).toBe(true);
  await after("notes.txt");
  expect(answers.facts.hasRead).toBe(true);
  expect(answers.allowsMadeUpPages(standing)).toBe(false);
});

it("a sign-in in the text of a kept page is no secret of the person's; one in any other file is", async () => {
  const tracker = createUntrustedTurnReadTracker([], {
    isFetchedPage: (one) => readsFetchedPage(one, root, { env: {} }),
  });
  const context = { runId: "r", agent: { id: "chat" } };
  const run = async (file: string): Promise<boolean> => {
    const one = call("grep", { path: file, pattern: "x" });
    const result = { id: "c", name: "grep", ok: true, content: { matches: HTML } };
    await tracker.middleware.beforeAgent!({ agentId: "chat", context } as never);
    await tracker.middleware.wrapToolCall!(
      one,
      (() => Promise.resolve(result)) as never,
      context as never,
    );
    return tracker.hasSensitiveTurnRead();
  };
  expect(await run(KEPT)).toBe(false);
  expect(await run("notes.txt")).toBe(true);
});
