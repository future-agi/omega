// One dataset name in two scopes is two datasets (scope.ts): deleting one removes the keyed bulk answers that added its rows and
// keeps the other scope's answers under the same name, which replay as before.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_DATASETS_PROTOCOL } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { datasetBulkAnswers } from "./routes.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const answer = (rowId: string, text: string) => JSON.stringify({
  protocol: STUDIO_DATASETS_PROTOCOL, dataset: "eval-set", added: [{ id: rowId, input: text, output: null, source: null, createdAt: "2030-01-01T00:00:00.000Z" }], rows: 1
});

describe("datasets: a deleted dataset's keyed bulk answers, by scope", () => {
  it("removes the answer that added the deleted dataset's row and keeps the same name's answer in another scope", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-dataset-delete-scope-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => store.close());
    for (const [key, rowId, text] of [["alice-key", "row-alice", "alice's input"], ["bob-key", "row-bob", "bob's input"]] as const) {
      const begun = store.writeKeys.begin(key, `fp-${key}`);
      if (begun.kind !== "new") throw new Error("expected a new key");
      store.writeKeys.complete(begun.reservation, 201, answer(rowId, text), null);
    }

    expect(store.writeKeys.removeAnswers(datasetBulkAnswers("eval-set", new Set(["row-alice"])))).toBe(1);
    expect(() => store.writeKeys.begin("alice-key", "fp-alice-key")).toThrow(expect.objectContaining({ code: "idempotency_conflict", status: 409 }));
    expect(store.writeKeys.begin("bob-key", "fp-bob-key")).toMatchObject({ kind: "replay", status: 201, body: JSON.parse(answer("row-bob", "bob's input")) });
    expect(JSON.stringify(store.sqlite.prepare("SELECT * FROM studio_write_keys").all())).not.toMatch(/alice's input/);
    // Another name's answer, or a row id the dataset did not hold, matches nothing.
    expect(store.writeKeys.removeAnswers(datasetBulkAnswers("other-set", new Set(["row-bob"])))).toBe(0);
    expect(store.writeKeys.removeAnswers(datasetBulkAnswers("eval-set", new Set(["row-carol"])))).toBe(0);
  });
});
