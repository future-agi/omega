import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_DATASET_ROW_LIMIT, studioDatasetRowLine } from "@omega/studio-protocol";
import { studioLocalFiles, type StudioLocalFiles } from "./files.js";
import { StudioDatasets } from "./store.js";

/**
 * Known issue 55: two `omega dev` servers on one project's dataset files. A request of the second server that arrives
 * while the first is between reading a dataset and writing it must not lose a row, bring one back, or pass the row limit.
 * The first server's files call `arrive` just before each write, standing for the second server's request arriving then.
 * The second server waits only briefly for the first: when it has to wait, its call fails with a timeout here and is made
 * again once the first server's call has returned, which is what a waiting server does.
 */
const AT = "2030-01-01T00:00:00.000Z";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function servers() {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-ki55-datasets-"));
  dirs.push(folder);
  const shared = studioLocalFiles(folder, ".jsonl");
  let arrive: (() => void) | undefined;
  const beforeWrite = () => { const next = arrive; arrive = undefined; next?.(); };
  // Every folder of files (the datasets folder and each key's folder under it) calls `arrive` before a write.
  const hooked = (files: StudioLocalFiles): StudioLocalFiles => ({
    location: files.location,
    fileOf: (name) => files.fileOf(name),
    names: () => files.names(),
    read: (name) => files.read(name),
    appendLine: (name, line) => { beforeWrite(); files.appendLine(name, line); },
    appendLines: (name, lines) => { beforeWrite(); files.appendLines(name, lines); },
    write: (name, text) => { beforeWrite(); files.write(name, text); },
    remove: (name) => { beforeWrite(); files.remove(name); },
    scoped: (segment) => hooked(files.scoped(segment)),
    moveTo: (name, target) => files.moveTo(name, target)
  });
  const firstFiles = hooked(shared);
  const first = new StudioDatasets(firstFiles);
  const second = new StudioDatasets(studioLocalFiles(folder, ".jsonl"), { lockTimeoutMs: 50 });
  /** Runs `call` on the first server with `request` (the second server's) arriving just before its write. */
  const overlap = <T>(call: () => T, request: () => void): { readonly result: T; readonly waited: boolean } => {
    let waited = false;
    arrive = () => {
      try {
        request();
      } catch (error) {
        if (!String(error).includes("Timed out")) throw error;
        waited = true;
      }
    };
    const result = call();
    if (waited) request();
    return { result, waited };
  };
  return { first, second, folder, overlap };
}

const row = (input: string) => ({ input, output: null, source: null });
const inputs = (datasets: StudioDatasets, name: string) => datasets.rows(name).map((stored) => stored.input);

describe("StudioDatasets shared by two omega dev servers", () => {
  it("keeps a row the other server adds while this one deletes a row", () => {
    const { first, second, overlap } = servers();
    const kept = first.add("qa", row("one"), AT).row;
    const dropped = first.add("qa", row("two"), AT).row;
    overlap(() => first.delete("qa", dropped.id), () => { second.add("qa", row("late"), AT); });
    expect(inputs(second, "qa")).toEqual(["one", "late"]);
    expect(second.rows("qa").map((stored) => stored.id)).toContain(kept.id);
  });

  it("does not bring back a row the other server deletes while this one edits a row", () => {
    const { first, second, overlap } = servers();
    const edited = first.add("qa", row("one"), AT).row;
    const deleted = first.add("qa", row("two"), AT).row;
    overlap(() => first.update("qa", edited.id, { output: "answer" }), () => { second.delete("qa", deleted.id); });
    expect(second.rows("qa").map((stored) => [stored.id, stored.output])).toEqual([[edited.id, "answer"]]);
  });

  it("does not bring back a dataset the other server removes while this one edits a row", () => {
    const { first, second, overlap } = servers();
    const edited = first.add("qa", row("one"), AT).row;
    overlap(() => {
      try {
        first.update("qa", edited.id, { output: "answer" });
      } catch (error) {
        if (!String(error).includes("No dataset is named") && !String(error).includes("has no row")) throw error;
      }
    }, () => { second.remove("qa"); });
    expect(second.list().datasets.map((dataset) => dataset.name)).toEqual([]);
  });

  it("refuses the row past the limit when both servers add the last row at once", () => {
    const { first, second, folder, overlap } = servers();
    const lines = Array.from({ length: STUDIO_DATASET_ROW_LIMIT - 1 }, (_, index) =>
      `${studioDatasetRowLine({ id: `row_${String(index)}`, input: index, output: null, source: null, createdAt: AT })}\n`).join("");
    writeFileSync(path.join(folder, "qa.jsonl"), lines, "utf8");
    first.migrate(); // a hand-written file of the older layout joins the unstamped key
    let refused: unknown;
    overlap(() => first.add("qa", row("mine"), AT), () => {
      try {
        second.add("qa", row("theirs"), AT);
      } catch (error) {
        if (!String(error).includes("already holds")) throw error;
        refused = error;
      }
    });
    expect(second.rows("qa")).toHaveLength(STUDIO_DATASET_ROW_LIMIT);
    expect(String(refused)).toContain(`already holds ${String(STUDIO_DATASET_ROW_LIMIT)} rows`);
  });
});
