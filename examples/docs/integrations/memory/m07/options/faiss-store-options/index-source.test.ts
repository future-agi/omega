// `indexConstructor` is used as given, with no package import. `loadModule` replaces the import, and
// `indexClass` picks the class the store builds: IndexFlatL2 here instead of the default
// IndexFlatIP. Each search builds a new index over the admitted vectors and asks it for all of them.
// A class the module does not export is refused, naming what it does export.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as standIn from "../../faiss-stand-in.ts";
import { conceptEmbedder } from "../../wire.ts";
import { main } from "./index-source.ts";

test("indexConstructor, loadModule and indexClass", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-faiss-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built: string[] = [];
  class Counted extends standIn.IndexFlatIP {
    constructor(dimension: number) {
      super(dimension);
      built.push(`Counted(${dimension})`);
    }
  }
  const module = {
    IndexFlatIP: class extends standIn.IndexFlatIP {
      constructor(dimension: number) {
        super(dimension);
        built.push(`IndexFlatIP(${dimension})`);
      }
    },
    IndexFlatL2: class extends standIn.IndexFlatL2 {
      constructor(dimension: number) {
        super(dimension);
        built.push(`IndexFlatL2(${dimension})`);
      }
    }
  };
  let loads = 0;
  const loadModule = async () => {
    loads += 1;
    return module;
  };
  const { found, refused } = await main(conceptEmbedder, Counted, loadModule, join(dir, "omega-faiss.json"));
  assert.deepEqual(found, [1, 1]);
  assert.equal(loads, 2, "the store with indexConstructor never loads the package");
  assert.deepEqual(built, ["Counted(4)", "IndexFlatL2(4)"]);
  assert.ok(standIn.searches.every((search) => search.k === search.total), "k is always the index's full count");
  assert.match(refused, /faiss-napi exports no IndexHNSW\. Exports seen: IndexFlatIP, IndexFlatL2/);
});
