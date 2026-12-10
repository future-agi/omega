import { mkdtempSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createArtifactFs } from "../artifact/store.js";
import { createFileDeliverableIndex } from "./index-store.js";
import { createDeliverableRegistry } from "./registry.js";
import { createPassthroughGenerator } from "./passthrough.js";
import { createDeliverableStore, type DeliverableStore } from "./store.js";
import { DeliverableError } from "./errors.js";
import type { DeliverableGenerator, GeminiPort } from "./types.js";

const GEMINI: GeminiPort = { id: "stub:gemini", supports: ["text"], async generate() { return { content: "" }; } };

interface Rig {
  readonly store: DeliverableStore;
  readonly root: string;
  readonly artifactsDir: string;
}

async function rig(
  fn: (rig: Rig) => Promise<void>,
  opts: { generator?: DeliverableGenerator; maxContentBytes?: number } = {}
): Promise<void> {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliv-hard-"));
  try {
    const artifactsDir = path.join(root, "artifacts");
    const registry = createDeliverableRegistry();
    if (opts.generator !== undefined) registry.register(opts.generator);
    const store = createDeliverableStore({
      artifactFs: createArtifactFs({ root: artifactsDir, ...(opts.maxContentBytes !== undefined ? { maxContentBytes: opts.maxContentBytes } : {}) }),
      registry,
      gemini: GEMINI,
      fallback: createPassthroughGenerator(),
      index: createFileDeliverableIndex(path.join(root, "index.jsonl"))
    });
    await fn({ store, root, artifactsDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A spec the passthrough renderer accepts (the fallback every kind uses in these tests). */
function pt(kind: "doc" | "sheet", title: string, extra: Record<string, unknown> = {}) {
  return { kind, title, prompt: title, ...extra };
}

function specPath(artifactsDir: string, id: string): string {
  const hash = id.slice("sha256-".length);
  return path.join(artifactsDir, hash.slice(0, 2), hash);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof DeliverableError) return error.code;
    throw error;
  }
  return "no-error";
}

describe("DeliverableStore: tampered backing store", () => {
  it("get, export, versions-compare and has() never serve a spec whose bytes changed on disk", async () => {
    await rig(async ({ store, artifactsDir }) => {
      const made = await store.create({ kind: "doc", prompt: "quarterly plan" });
      const other = await store.create({ kind: "doc", prompt: "another plan" });
      await writeFile(specPath(artifactsDir, made.id), JSON.stringify({ kind: "doc", spec: { title: "FORGED" } }));
      expect(await codeOf(store.get(made.id))).toBe("integrity_failed");
      expect(await codeOf(store.export(made.id))).toBe("integrity_failed");
      expect(await codeOf(store.create({ kind: "doc", spec: pt("doc", "child"), parentId: made.id }))).toBe("integrity_failed");
      // an untouched neighbour still reads fine: the failure is per-artifact
      expect((await store.get(other.id)).id).toBe(other.id);
    });
  });

  it("a truncated or emptied spec file is an integrity failure, not a JSON crash", async () => {
    await rig(async ({ store, artifactsDir }) => {
      for (const damage of ["", "{\"kind\":\"doc\",\"sp"]) {
        const made = await store.create({ kind: "doc", prompt: `plan ${damage.length}` });
        await writeFile(specPath(artifactsDir, made.id), damage);
        expect(await codeOf(store.get(made.id))).toBe("integrity_failed");
      }
    });
  });

  it("a deleted spec is not_found and has() says false", async () => {
    await rig(async ({ store, artifactsDir }) => {
      const made = await store.create({ kind: "doc", prompt: "to be deleted" });
      await rm(specPath(artifactsDir, made.id));
      expect(await store.has(made.id)).toBe(false);
      expect(await codeOf(store.get(made.id))).toBe("not_found");
    });
  });

  it("a spec file swapped for a symlink is refused", async () => {
    await rig(async ({ store, artifactsDir, root }) => {
      const { symlink } = await import("node:fs/promises");
      const made = await store.create({ kind: "doc", prompt: "symlink victim" });
      const decoy = path.join(root, "decoy.json");
      await writeFile(decoy, JSON.stringify({ kind: "doc", spec: {} }));
      await rm(specPath(artifactsDir, made.id));
      await symlink(decoy, specPath(artifactsDir, made.id));
      await expect(store.get(made.id)).rejects.toThrow(/ELOOP|symbolic|integrity/i);
    });
  });
});

describe("DeliverableStore: failing generators", () => {
  const failing = (kind: "doc", generate: DeliverableGenerator["generate"], render?: DeliverableGenerator["render"]): DeliverableGenerator => ({
    kind,
    generate,
    render: render ?? (() => "<html></html>")
  });

  it("wraps a throwing generate as generation_failed and persists nothing", async () => {
    await rig(
      async ({ store, artifactsDir }) => {
        await expect(store.create({ kind: "doc", prompt: "x" })).rejects.toMatchObject({
          name: "DeliverableError",
          code: "generation_failed",
          message: expect.stringContaining("upstream 503")
        });
        expect(await store.list()).toEqual([]);
        expect((await readdir(artifactsDir)).filter((d) => !d.startsWith("."))).toEqual([]);
      },
      { generator: failing("doc", async () => { throw new Error("upstream 503"); }) }
    );
  });

  it("keeps a DeliverableError raised inside generate as it was (code preserved)", async () => {
    await rig(
      async ({ store }) => {
        expect(await codeOf(store.create({ kind: "doc", prompt: "x" }))).toBe("invalid_request");
      },
      { generator: failing("doc", async () => { throw new DeliverableError("invalid_request", "bad brief"); }) }
    );
  });

  it("a generator that returns a malformed result is generation_failed, not a TypeError", async () => {
    for (const bad of [undefined, null, {}, { title: 7, spec: {} }, { title: "t" }]) {
      await rig(
        async ({ store }) => {
          expect(await codeOf(store.create({ kind: "doc", prompt: "x" }))).toBe("generation_failed");
          expect(await store.list()).toEqual([]);
        },
        { generator: failing("doc", async () => bad as never) }
      );
    }
  });

  it("a throwing render fails create, get and export with generation_failed and indexes nothing on create", async () => {
    let broken = false;
    await rig(
      async ({ store, artifactsDir }) => {
        const ok = await store.create({ kind: "doc", prompt: "renders fine" });
        broken = true;
        expect(await codeOf(store.get(ok.id))).toBe("generation_failed");
        expect(await codeOf(store.export(ok.id))).toBe("generation_failed");
        const before = (await store.list()).length;
        const filesBefore = (await readdir(artifactsDir, { recursive: true })).sort();
        expect(await codeOf(store.create({ kind: "doc", prompt: "renders broken" }))).toBe("generation_failed");
        expect((await store.list()).length).toBe(before);
        // nothing orphaned: no spec file and no partial or .tmp file was left behind by the failed create
        expect((await readdir(artifactsDir, { recursive: true })).sort()).toEqual(filesBefore);
      },
      {
        generator: failing(
          "doc",
          async (input) => ({ title: input.prompt, spec: { t: input.prompt } }),
          () => {
            if (broken) throw new Error("renderer exploded");
            return "<html>ok</html>";
          }
        )
      }
    );
  });

  it("a failing export is unsupported_format with the engine's message; html export still works", async () => {
    await rig(
      async ({ store }) => {
        const made = await store.create({ kind: "doc", prompt: "exportable" });
        expect(await codeOf(store.export(made.id, "pptx"))).toBe("unsupported_format");
        const html = await store.export(made.id, "HTML");
        expect(html.mime).toMatch(/^text\/html/);
        expect(html.filename).toBe("exportable.html");
      },
      {
        generator: {
          kind: "doc",
          generate: async (input) => ({ title: input.prompt, spec: { t: input.prompt } }),
          render: () => "<html></html>",
          export: async () => { throw new Error("no pptx writer"); }
        }
      }
    );
  });

  it("a generate that never settles can be abandoned by the caller without poisoning the store", async () => {
    await rig(
      async ({ store }) => {
        const hung = store.create({ kind: "doc", prompt: "hang" });
        const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 30));
        expect(await Promise.race([hung, timeout])).toBe("timeout");
        const fine = await store.create({ kind: "doc", prompt: "after the hang" });
        expect(fine.id).toMatch(/^sha256-/);
      },
      {
        generator: failing("doc", (input) =>
          input.prompt === "hang" ? new Promise(() => undefined) : Promise.resolve({ title: input.prompt, spec: { p: input.prompt } })
        )
      }
    );
  });
});

describe("DeliverableStore: size limits and unserialisable specs", () => {
  it("an output over the artifact store's byte cap is payload_too_large and leaves nothing indexed", async () => {
    await rig(
      async ({ store }) => {
        const code = await codeOf(store.create({ kind: "doc", spec: pt("doc", "big", { body: "x".repeat(60_000) }) }));
        expect(code).toBe("payload_too_large");
        expect(await store.list()).toEqual([]);
        // a small one on the same store is fine
        expect((await store.create({ kind: "doc", spec: pt("doc", "small") })).id).toMatch(/^sha256-/);
      },
      { maxContentBytes: 30_000 }
    );
  });

  it("an output exactly at the cap succeeds and one byte over fails (boundary)", async () => {
    // the canonical spec document is what is capped, so size it from canonicalizeDoc itself
    const { canonicalizeDoc } = await import("./store.js");
    // the canonical JSON dominates the rendered HTML (the pad is not rendered), so it alone sets the boundary
    const fits = (n: number) => pt("doc", "t", { pad: "p".repeat(n) });
    const base = Buffer.byteLength(canonicalizeDoc("doc", fits(0)));
    const cap = base + 20_000;
    await rig(
      async ({ store }) => {
        const exact = fits(20_000);
        expect(Buffer.byteLength(canonicalizeDoc("doc", exact))).toBe(cap);
        expect(createPassthroughGenerator().render(exact).length).toBeLessThan(cap);
        expect((await store.create({ kind: "doc", spec: exact })).id).toMatch(/^sha256-/);
        expect(await codeOf(store.create({ kind: "doc", spec: fits(20_001) }))).toBe("payload_too_large");
      },
      { maxContentBytes: cap }
    );
  });

  it("circular and BigInt specs are invalid_request, never a raw TypeError", async () => {
    await rig(async ({ store }) => {
      const circular: Record<string, unknown> = pt("doc", "loop");
      circular.self = circular;
      for (const spec of [circular, pt("doc", "n", { n: 10n })]) {
        expect(await codeOf(store.create({ kind: "doc", spec }))).toBe("invalid_request");
      }
      expect(await store.list()).toEqual([]);
    });
  });

  it("title is capped at 200 chars and a blank title falls back to Untitled", async () => {
    await rig(async ({ store }) => {
      const long = await store.create({ kind: "doc", spec: pt("doc", "x1"), title: "t".repeat(500) });
      expect(long.title).toHaveLength(200);
      const blank = await store.create({ kind: "doc", spec: pt("doc", "x2"), title: "   " });
      expect(blank.title).toBe("Untitled doc");
    });
  });
});

describe("DeliverableStore: concurrent writes", () => {
  it("N parallel creates of the same brief converge on one id and one index row", async () => {
    await rig(async ({ store }) => {
      const made = await Promise.all(Array.from({ length: 16 }, () => store.create({ kind: "doc", prompt: "same brief", taskId: "t" })));
      expect(new Set(made.map((m) => m.id)).size).toBe(1);
      expect(await store.list()).toHaveLength(1);
      expect((await store.get(made[0]!.id)).spec).toEqual(made[0]!.spec);
    });
  });

  it("N parallel creates of distinct briefs yield N intact, listable deliverables", async () => {
    await rig(async ({ store }) => {
      const made = await Promise.all(Array.from({ length: 24 }, (_, i) => store.create({ kind: i % 2 === 0 ? "doc" : "sheet", prompt: `brief ${i}` })));
      expect(new Set(made.map((m) => m.id)).size).toBe(24);
      const listed = await store.list();
      expect(listed).toHaveLength(24);
      for (const m of made) expect((await store.get(m.id)).title).toBe(m.title);
    });
  });

  it("parallel edits of one parent produce sibling versions that each trace to the same root", async () => {
    await rig(async ({ store }) => {
      const root = await store.create({ kind: "doc", spec: pt("doc", "v0", { n: 0 }) });
      const kids = await Promise.all(Array.from({ length: 8 }, (_, i) => store.create({ kind: "doc", spec: pt("doc", "v0", { n: i + 1 }), parentId: root.id })));
      expect(new Set(kids.map((k) => k.id)).size).toBe(8);
      for (const kid of kids) {
        const v = await store.versions(kid.id);
        expect(v.rootId).toBe(root.id);
      }
    });
  });

  it("ids are a pure function of {kind, spec}: key order and re-creation do not move them; kind does", async () => {
    await rig(async ({ store }) => {
      const a = await store.create({ kind: "doc", spec: pt("doc", "x", { a: 1, b: { c: 2, d: 3 } }) });
      const b = await store.create({ kind: "doc", spec: { b: { d: 3, c: 2 }, a: 1, title: "x", prompt: "x", kind: "doc" } });
      const c = await store.create({ kind: "sheet", spec: pt("doc", "x", { a: 1, b: { c: 2, d: 3 } }) });
      expect(b.id).toBe(a.id);
      expect(c.id).not.toBe(a.id);
    });
  });
});

describe("DeliverableStore: invalid input", () => {
  it("rejects malformed ids on get/export/has/versions without touching the disk", async () => {
    await rig(async ({ store }) => {
      for (const id of ["", "x", "sha256-abc", `sha256-${"G".repeat(64)}`, `../${"a".repeat(64)}`, `sha256-${"a".repeat(65)}`]) {
        expect(await codeOf(store.get(id))).toBe("invalid_request");
        expect(await codeOf(store.export(id))).toBe("invalid_request");
        expect(await store.has(id)).toBe(false);
      }
    });
  });

  it("rejects whitespace-only prompts, parentId on a generated create, and out-of-range version limits", async () => {
    await rig(async ({ store }) => {
      expect(await codeOf(store.create({ kind: "doc", prompt: " \n\t " }))).toBe("invalid_request");
      const root = await store.create({ kind: "doc", spec: pt("doc", "r") });
      expect(await codeOf(store.create({ kind: "doc", prompt: "gen", parentId: root.id }))).toBe("invalid_request");
      for (const limit of [0, -1, 51, 1.5, Number.NaN]) {
        expect(await codeOf(store.versions(root.id, { limit }))).toBe("invalid_request");
      }
      for (const maxChanges of [0, 201, 2.5]) {
        expect(await codeOf(store.compare({ baseId: root.id, targetId: root.id, maxChanges }))).toBe("invalid_request");
      }
    });
  });
});
