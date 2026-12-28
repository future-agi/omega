// A step that runs a graph of its own once for each item, end to end against the BUILT `omega dev`: item 2 of 3 is still
// shown one level deeper after a reload, and the trail says which one it is.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const PARCELS = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep } from "@omega/core";
const print = tool({ name: "print_label", description: "Prints a label.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ parcel }) => ({ printed: "Label of " + JSON.stringify(parcel) }) });
const label = defineWorkflow({ id: "label", name: "Label", steps: [inputStep("in"), toolStep("print", print, { arguments: { parcel: "{{input}}" } }), outputStep("out")] });
const parcel = defineWorkflow({ id: "parcel", name: "Parcel", steps: [inputStep("start"), subworkflowStep("label", label), outputStep("done")] });
export const workflow = defineWorkflow({ id: "post", name: "Post", steps: [inputStep("input"), mapStep("parcels", parcel, { inputFrom: "input.items" }), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("an item of a repeated step in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`item-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "post.ts"), PARCELS);
    const file = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { entries: object[] };
    manifest.entries.push({
      id: "post",
      kind: "workflow",
      module: "./entries/post.ts",
      export: "workflow",
      label: "Post",
    });
    writeFileSync(file, JSON.stringify(manifest));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("is still the one shown after a reload, one level deeper", async () => {
    const thread = (await dev.api("/studio/v1/threads", { entryId: "post" })) as { id: string };
    const run = (await dev.api(`/studio/v1/threads/${thread.id}/runs`, {
      input: { items: ["P-21", "P-22", "P-23"] },
    })) as { id: string };
    const { nodes } = (await dev.api("/studio/v1/entries/post/graph?xray=2")) as {
      nodes: { id: string; localId: string }[];
    };
    const id = (local: string) => nodes.find((node) => node.localId === local)!.id;
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      const at = (query: Record<string, string>) =>
        `${dev.link.split("#")[0]!}#/t/${thread.id}?${new URLSearchParams({ run: run.id, ...query })}`;
      await page.goto(at({ focus: id("parcels"), xray: "1" }));
      await page.getByLabel("Subgraph item").selectOption("1");
      await expect.poll(() => page.url()).toContain("item=");
      const item = new URLSearchParams(page.url().split("?")[1]).get("item")!;
      await page.goto(at({ focus: id("label"), node: id("print"), xray: "2", item }));
      const shown = async () => {
        await expect
          .poll(() => page.getByRole("navigation", { name: "Graph location" }).textContent())
          .toContain("item 2 of 3");
        await expect
          .poll(() => page.locator('[data-testid="step-did"]').textContent())
          .toContain("P-22");
      };
      await shown();
      await page.reload();
      await shown();
    } finally {
      await context.close();
    }
  }, 90_000);
});
