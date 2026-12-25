import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { buildVertexEmbedder } from "./cognee-h2h-score.js";

it("a file that is not valid JSON is named with the place, and nothing of its text is repeated", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-score-not-json-"));
  try {
    const file = path.join(root, "a.json");
    writeFileSync(file, `{\n  "private_key": ${["zqv", "wkx", "jyp"].join("")}\n}`);
    const said = await buildVertexEmbedder(file, "p").then(
      () => "nothing was thrown",
      (error: Error) => `${error.message} ${String(error.cause)}`,
    );
    expect(said).toBe(`${file} is not valid JSON at line 2 column 18 undefined`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
