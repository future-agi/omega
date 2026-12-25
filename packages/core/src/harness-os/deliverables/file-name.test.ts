import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createArtifactFs } from "../artifact/store.js";
import { exportDoc } from "./doc/export.js";
import { fileSlug } from "./file-name.js";
import { createPassthroughGenerator } from "./passthrough.js";
import { createDeliverableRegistry } from "./registry.js";
import { createDeliverableStore } from "./store.js";
import { exportSheet } from "./sheet/export.js";
import { renderSheetHtml } from "./sheet/render.js";
import type { SheetSpec } from "./sheet/types.js";
import { exportResearch } from "./research/export.js";
import { exportViz } from "./viz/export.js";
import { renderVizHtml } from "./viz/render.js";

describe("the download name of a deliverable", () => {
  it("keeps the letters and marks of every language", () => {
    expect(fileSlug("四半期の予算 2026", "sheet")).toBe("四半期の予算-2026");
    expect(fileSlug("त्रैमासिक बजट", "sheet")).toBe("त्रैमासिक-बजट");
    expect(fileSlug("ميزانية الربع", "sheet")).toBe("ميزانية-الربع");
    expect(fileSlug("Übersicht: Größe & Preis", "sheet")).toBe("übersicht-größe-preis");
    // The same letter typed as one character or as a letter with a mark gives one name.
    expect(fileSlug("U\u0308bersicht", "sheet")).toBe("übersicht");
  });

  it("gives a Latin title the name it always had", () => {
    expect(fileSlug("Hello, World! 2026", "document")).toBe("hello-world-2026");
    expect(fileSlug("  Q4 budget (final) ", "sheet")).toBe("q4-budget-final");
    expect(fileSlug("///", "document")).toBe("document");
    expect(fileSlug("x".repeat(300), "sheet")).toBe("x".repeat(60));
  });

  it("is safe on Windows, macOS and Linux", () => {
    expect(fileSlug('a/b\\c:d*e?f"g<h>i|j\u0000k', "sheet")).toBe("a-b-c-d-e-f-g-h-i-j-k");
    expect(fileSlug("CON", "sheet")).toBe("con-sheet");
    expect(fileSlug("COM1.", "document")).toBe("com1-document");
    expect(fileSlug("COM¹", "document")).toBe("com¹-document");
    expect(fileSlug("../../etc", "sheet")).toBe("etc");
    expect(fileSlug("🎉", "sheet")).toBe("sheet");
    // At most 255 bytes with the extension, and never half a letter.
    for (const title of ["語", "𠮷", "क्षि", "e\u0301\u0302\u0303"]) {
      const name = fileSlug(title.repeat(300), "sheet", 200);
      expect(Buffer.byteLength(`${name}.xlsx`)).toBeLessThanOrEqual(255);
      expect(title.repeat(300).normalize("NFC").startsWith(name)).toBe(true);
      expect(name).not.toMatch(/\p{Cs}/u);
    }
  });

  it("is used by the picture buttons of a chart page", () => {
    const page = (title: string): string =>
      renderVizHtml({
        version: "omega-viz-spec/v1",
        title,
        layout: { columns: 1 },
        charts: [],
      } as never);
    expect(page("CON")).toContain('data-file="con-dashboard"');
    expect(page("売上 2026")).toContain('data-file="売上-2026"');
    expect(page("CON")).toContain("getAttribute('data-file')");
  });

  it("is used by the exporters and by the preview's own CSV button", async () => {
    const title = "売上 2026";
    const sheet: SheetSpec = {
      version: "omega-sheet-spec/v1",
      title,
      sheets: [{ name: "四月", columns: [{ header: "a", type: "text" }], rows: [["x"]] }],
    };
    expect((await exportSheet(sheet, "xlsx")).filename).toBe("売上-2026.xlsx");
    expect(renderSheetHtml(sheet)).toContain('data-file="四月"');
    expect(
      (await exportDoc({ version: "omega-doc-spec/v1", title, blocks: [] } as never, "md"))
        .filename,
    ).toBe("売上-2026.md");
    expect(
      (
        await exportResearch(
          {
            version: "omega-research-spec/v1",
            title,
            summary: "",
            sections: [],
            sources: [],
          } as never,
          "md",
        )
      ).filename,
    ).toBe("売上-2026.md");
    expect(
      (await exportViz({ version: "omega-viz-spec/v1", title, panels: [] } as never, "json"))
        .filename,
    ).toBe("売上-2026.json");
    const artifactFs = createArtifactFs({ root: mkdtempSync(join(tmpdir(), "file-name-")) });
    const store = createDeliverableStore({
      artifactFs,
      registry: createDeliverableRegistry(),
      gemini: {} as never,
      fallback: createPassthroughGenerator(),
    });
    const { id } = await store.create({ kind: "app", prompt: title });
    expect((await store.export(id)).filename).toBe("売上-2026.html");
  });
});
