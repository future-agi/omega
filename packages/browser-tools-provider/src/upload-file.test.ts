import { InMemoryPermissionStore, PermissionController, type JsonObject, type ToolExecutionContext } from "@omega/core";
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolResult } from "./index.js";

const context = {
  agent: { id: "upload-regression", name: "Upload regression", instructions: "Test browser uploads", model: "test" },
  sessionId: "upload-session", runId: "upload-run", traceId: "upload-trace",
} as ToolExecutionContext;
const csv = "name,amount\nalpha,7\n";
const attachment = { name: "import.csv", mimeType: "text/csv", bytes: Buffer.from(csv) };

function toolFor(provider: ReturnType<typeof createOmegaPlaywrightBrowserToolsProvider>) {
  const tool = createBrowserToolsForProvider(provider).find(tool => tool.name === "browser_upload_file");
  expect(tool, "browser_upload_file").toBeDefined();
  return async (input: JsonObject) => await tool!.execute(input, context) as OmegaBrowserToolResult;
}

describe("file upload tool contract (a3-agent-browser-03)", () => {
  it("requires browser permission before resolving an attachment or opening a page", async () => {
    const resolveUploadAttachment = vi.fn(async () => attachment);
    const options = { screenshot: false, resolveUploadAttachment };
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    const tool = createBrowserToolsForProvider(provider, {
      permissionController: new PermissionController(new InMemoryPermissionStore()),
      permissionEnforcement: { mode: "all-permissions" },
    }).find(tool => tool.name === "browser_upload_file");
    expect(tool).toBeDefined();
    expect(tool!.annotations).toMatchObject({ readOnly: false, destructive: true, openWorld: true });
    expect(tool!.inputSchema.properties).toHaveProperty("attachmentId");
    expect(tool!.inputSchema.properties).not.toHaveProperty("path");
    await expect(tool!.execute({ attachmentId: "owner-file", selector: "input[type=file]" }, context))
      .rejects.toMatchObject({ name: "ToolPermissionRequiredError" });
    expect(resolveUploadAttachment).not.toHaveBeenCalled();
    expect(provider.hasPage()).toBe(false);
  });

  it("does not interpret a file id as a host path when no trusted resolver is installed", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    await expect(toolFor(provider)({ attachmentId: "/tmp/import.csv", selector: "input[type=file]" }))
      .rejects.toThrow(/attachment resolver|not available/i);
    expect(provider.hasPage()).toBe(false);
  });
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("file-backed browser forms (a3-agent-browser-03)", () => {
  it.each([false, true])("imports authorized bytes through a file control (hidden=%s)", async hidden => {
    const resolveUploadAttachment = vi.fn(async (id: string, sessionId: string | undefined) => {
      if (id !== "owner-file" || sessionId !== "owner-session") throw new Error("Attachment unavailable");
      return attachment;
    });
    const options = { screenshot: false, resolveUploadAttachment };
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    provider.bindSession("owner-session");
    try {
      // A visible file input is also exposed as a button; keep its label distinct from the Import action.
      await provider.open({ url: `data:text/html,${encodeURIComponent(`<title>CSV import</title>
<label for="upload">CSV file</label><input id="upload" type="file" ${hidden ? "hidden" : ""} onchange="document.getElementById('import').disabled=false">
<button id="import" disabled onclick="(async()=>{document.getElementById('out').textContent=await document.getElementById('upload').files[0].text()})()">Import</button><pre id="out"></pre>`)}` });
      const upload = toolFor(provider);
      const result = await upload({ attachmentId: "owner-file", label: "CSV file" });
      expect(result.action).toBe("upload_file");
      expect(resolveUploadAttachment).toHaveBeenCalledWith("owner-file", "owner-session");
      const page = (provider as unknown as { page: Page }).page;
      expect(await page.locator("#upload").evaluate(element => {
        const file = (element as HTMLInputElement).files?.[0];
        return { name: file?.name, size: file?.size, type: file?.type };
      })).toEqual({ name: "import.csv", size: Buffer.byteLength(csv), type: "text/csv" });
      await provider.click({ role: "button", name: "Import", timeoutMs: 1_000 });
      const imported = await provider.waitFor({ text: "alpha,7", timeoutMs: 2_000 });
      expect(imported.textPreview).toContain("alpha,7");
    } finally { await provider.close(); }
  }, 15_000);

  it.each(["unknown", "oversized", "takeover", "session"])("refuses %s attachment resolution without setting files", async failure => {
    const resolveUploadAttachment = vi.fn(async () => {
      if (failure === "unknown") throw new Error("Attachment unavailable");
      if (failure === "takeover") { provider.lockAgentInput(); provider.unlockAgentInput(); }
      if (failure === "session") provider.bindSession("another-session");
      return failure === "oversized" ? { ...attachment, bytes: new Uint8Array(10 * 1024 * 1024 + 1) } : attachment;
    });
    const options = { screenshot: false, resolveUploadAttachment };
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    provider.bindSession("owner-session");
    try {
      await provider.open({ url: "data:text/html,<title>Upload</title><input type=file>" });
      const page = (provider as unknown as { page: Page }).page;
      await expect(toolFor(provider)({ attachmentId: "owner-file", selector: "input[type=file]" })).rejects.toThrow();
      expect(await page.locator("input").evaluate(element => (element as HTMLInputElement).files!.length)).toBe(0);
    } finally { await provider.close(); }
  }, 15_000);
});
