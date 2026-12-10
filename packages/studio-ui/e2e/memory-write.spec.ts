import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import type { StudioRunMemory, StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("Memory editing in Chromium through built omega dev", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("memory-write-chromium");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("adds, edits and deletes a session memory from a workflow turn", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "router" });
      // A run for a named user, as a signed-in caller's would be: core lets a caller edit and delete only its own records,
      // and a session record without an owner is shared (only an administrator may change it).
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { question: "Remember a router preference." }, userId: "studio-e2e-user" });
      expect(run.status).toBe("succeeded"); expect(run.threadId).toBe(thread.id);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      await turnAction(page, "memory");
      const drawer = page.getByRole("dialog", { name: "Memory", exact: true });
      await drawer.waitFor();
      const readMemory = async () => {
        const memory = await page.evaluate(async ({ route, token }) => {
          const response = await fetch(route, { headers: { authorization: `Bearer ${token}` } });
          if (!response.ok) throw new Error(`Memory returned HTTP ${response.status}`);
          return await response.json() as StudioRunMemory;
        }, { route: `/studio/v1/runs/${encodeURIComponent(run.id)}/memory`, token: dev.token });
        expect(memory.available).toBe(true);
        if (!memory.available) throw new Error("Memory is unavailable");
        return memory;
      };
      expect((await readMemory()).writableScopes).toContain("session");
      await drawer.getByRole("button", { name: "Add memory", exact: true }).click();
      const form = drawer.getByRole("form", { name: "Add memory", exact: true });
      expect(await form.getByLabel("Memory scope", { exact: true }).inputValue()).toBe("session");
      await form.getByLabel("Memory content", { exact: true }).fill("Prefer short router answers");
      await form.getByLabel("Memory tags", { exact: true }).fill("manual, router");
      await form.getByRole("button", { name: "Save", exact: true }).click();
      const addedRow = drawer.getByRole("listitem").filter({ hasText: "Prefer short router answers" });
      await addedRow.waitFor();
      const added = (await readMemory()).records.find((record) => record.content === "Prefer short router answers");
      expect(added).toMatchObject({ scope: "session", tags: ["manual", "router"] });
      if (added === undefined) throw new Error("Created memory is missing");

      await addedRow.getByRole("button", { name: "View details", exact: true }).click();
      const detail = drawer.getByRole("region", { name: "Memory detail", exact: true });
      await detail.getByRole("button", { name: "Edit", exact: true }).click();
      await detail.getByLabel("Memory content", { exact: true }).fill("Prefer detailed router answers");
      const patched = page.waitForResponse((response) => response.request().method() === "PATCH" && response.url().includes("/memory/"));
      await detail.getByRole("button", { name: "Save", exact: true }).click();
      const patch = await patched;
      const patchBody = await patch.text();
      // On failure, say what the route answered (never the dev server's output: its link carries the project key).
      if (patch.status() !== 200) console.info(`[memory] PATCH ${patch.status()} ${patchBody}`);
      expect(patch.status(), patchBody).toBe(200);
      await detail.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await detail.getByRole("button", { name: "Close memory detail", exact: true }).click();
      const editedRow = drawer.getByRole("listitem").filter({ hasText: "Prefer detailed router answers" });
      await editedRow.waitFor();
      expect(await addedRow.count()).toBe(0);
      const afterEdit = await readMemory();
      const edited = afterEdit.records.find((record) => record.content === "Prefer detailed router answers");
      expect(edited).toMatchObject({ scope: "session", tags: ["manual", "router"], metadata: { supersedes: [added.id] } });
      expect(afterEdit.records.some((record) => record.id === added.id)).toBe(false);
      if (edited === undefined) throw new Error("Edited memory is missing");

      await editedRow.getByRole("button", { name: "View details", exact: true }).click();
      await detail.getByRole("button", { name: "Delete", exact: true }).click();
      const confirmation = detail.getByRole("group", { name: "Delete memory confirmation", exact: true });
      await confirmation.waitFor();
      expect((await readMemory()).records.some((record) => record.id === edited.id)).toBe(true);
      await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
      await drawer.getByRole("button", { name: "Add memory", exact: true }).waitFor();
      await detail.waitFor({ state: "detached" });
      expect(await editedRow.count()).toBe(0);
      expect((await readMemory()).records.some((record) => record.id === edited.id)).toBe(false);
    } finally {
      try {
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } finally { await watched.context.close(); }
    }
  }, 120_000);
});
