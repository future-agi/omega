// Pin: the provider's disk cap reads Playwright's PRIVATE download internals (`download._artifact._initializer.absolutePath`,
// browser-downloads.ts playwrightArtifactPath) and cancels/deletes through `download.cancel()` / `download.delete()`. If a
// playwright upgrade renames them, the path reads come back undefined and the cap degrades to "unverifiable" without any
// other test noticing. The client `Download` class is not exported (and a real one needs a live browser), so this pins the
// closest stable thing: the shipped client source of the installed playwright-core. It fails loudly when the shape moves.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const playwrightCore = dirname(createRequire(require.resolve("playwright/package.json")).resolve("playwright-core/package.json"));
const bundle = readFileSync(join(playwrightCore, "lib", "coreBundle.js"), "utf8");

/** The text of `Name = class ... {` up to its closing `};` at the same indent. */
function classBody(name: string): string {
  const match = new RegExp(`^( *)${name} = class[^\\n]*\\n([\\s\\S]*?)\\n\\1\\};`, "mu").exec(bundle);
  if (match === null) throw new Error(`playwright-core no longer ships a client class named ${name}; update the download disk-cap reader.`);
  return match[2]!;
}

describe("installed playwright-core still exposes the private download artifact the disk cap reads", () => {
  const download = classBody("Download2");

  it("the client Download keeps its artifact on `_artifact`", () => {
    expect(download).toMatch(/constructor\([^)]*\bartifact\b[^)]*\)/u);
    expect(download).toMatch(/this\._artifact\s*=\s*artifact\b/u);
  });

  it("cancel() and delete() still go through the artifact", () => {
    expect(download).toMatch(/async cancel\(\)\s*\{\s*return await this\._artifact\.cancel\(\)/u);
    expect(download).toMatch(/async delete\(\)\s*\{\s*return await this\._artifact\.delete\(\)/u);
  });

  it("path() still resolves through the artifact", () => {
    expect(download).toMatch(/async path\(\)\s*\{\s*return await this\._artifact\.pathAfterFinished\(\)/u);
  });

  it("the artifact's initializer carries `absolutePath` and is kept as `_initializer`", () => {
    expect(bundle).toMatch(/\babsolutePath: tString\b/u); // the protocol's artifact initializer field
    expect(bundle).toMatch(/this\._initializer = initializer;/u); // ChannelOwner keeps it under the private name
    // The sibling client class that exposes the same file reads it exactly the way the provider does.
    expect(classBody("Video")).toMatch(/this\._artifact\._initializer\.absolutePath/u);
  });
});
