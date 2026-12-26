// A channel of the shared state holds a value of the project's env, end to end against the BUILT `omega dev`: who changes one part of it
// and sends the rest back as it is shown keeps the hidden part, and the next step gets the real one; the boxes say what they take.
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

const OPENS = "gate-7f3a-for-tests";
const SIDE = "side-20d4-for-tests";
const GATE = `import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, tool, toolStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "gate-model", respond: () => "Noted." });
const draft = agent({ id: "draft-agent", name: "Draft", model: "gate-model", instructions: "Write one note.", memory: false });
const gate = tool({
  name: "open_gate", description: "Opens the gate.", inputSchema: { type: "object" }, annotations: { readOnly: true },
  execute: async (state: { access: { key: string }; doors: { name: string; key: string }[] }) => {
    const door = state.doors[0]!, fits = door.key === (door.name === "side" ? process.env.SIDE_KEY : process.env.GATE_KEY);
    return (state.access.key === process.env.GATE_KEY ? "The gate opened" : "Wrong code") + (fits ? ", so did " : ", locked: ") + door.name;
  }
});
export const workflow = defineWorkflow({
  id: "state-edit", name: "Gate",
  steps: [inputStep("input"), agentStep("draft", draft), toolStep("open", gate, { inputFrom: "state" })],
  edges: [workflowEdge("input", "draft"), workflowEdge("draft", "open")],
  state: { channels: {
    title: { reducer: "last", default: "Original title" }, notes: { reducer: "append", default: ["Seed note."] },
    access: { reducer: "last", default: { region: "north", key: process.env.GATE_KEY ?? "" } },
    doors: { reducer: "last", default: [{ name: "main", key: process.env.GATE_KEY ?? "" }, { name: "side", key: process.env.SIDE_KEY ?? "" }] }
  } }
});
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())(
  "a hidden value in the shared state in %s (built omega dev)",
  (engine) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    beforeAll(async () => {
      ws = await workspace(`state-hidden-${engine}`);
      const file = path.join(ws.project, "entries", "state-edit.ts");
      // The step after the edit opens the gate with the key that the state holds.
      writeFileSync(file, GATE);
      const manifest = path.join(ws.project, "omega.studio.json");
      const project = JSON.parse(readFileSync(manifest, "utf8")) as { entries: { id: string }[] };
      writeFileSync(
        manifest,
        JSON.stringify({
          ...project,
          entries: project.entries
            .filter((entry) => entry.id === "state-edit")
            .map((entry) => ({ ...entry, env: { GATE_KEY: OPENS, SIDE_KEY: SIDE } })),
        }),
      );
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
    }, 120_000);
    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it("keeps it when the rest is changed, and says what each box takes", async () => {
      const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const page = await watched.context.newPage();
        page.setDefaultTimeout(30_000);
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        await page.evaluate(() => {
          window.location.hash = "#/e/state-edit";
        });
        await page.getByTestId("composer-message").fill("Open it.");
        await page.keyboard.press("Enter");
        const turn = page.locator('[data-testid="turn"][data-turn="1"][data-status="succeeded"]');
        await turn.waitFor();
        await expect.poll(() => turn.innerText(), { timeout: 10_000 }).toContain("The gate opened");
        await turn.getByTestId("turn-menu").click();
        await turn.getByRole("menuitem", { name: "Edit state", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Edit state", exact: true });
        await drawer.waitFor();
        const channel = (name: string) => drawer.getByTestId(`edit-state-channel-${name}`);
        expect(await channel("access").innerText()).toContain(
          '{"region":"north","key":"[redacted]"}',
        );

        const save = drawer.getByTestId("edit-state-save");
        await drawer.getByTestId("edit-state-channel-add-notes").fill('"Customer called"');
        expect(await channel("notes").innerText()).toContain("notes takes a list in [ ]");
        expect(await save.isDisabled()).toBe(true);
        await drawer.getByTestId("edit-state-channel-add-notes").fill('["Customer called"]');
        await drawer.getByTestId("edit-state-channel-add-title").fill("New title without quotes");
        await drawer
          .getByTestId("edit-state-channel-add-access")
          .fill('{"region":"[redacted]","key":"[redacted]"}');
        expect(await channel("access").innerText()).toContain("access.region holds [redacted]");
        expect(await save.isDisabled()).toBe(true);
        await drawer
          .getByTestId("edit-state-channel-add-access")
          .fill('{"region":"south","key":"[redacted]"}');
        expect(await channel("access").innerText()).toContain(
          "Kept as it is (hidden): access.key.",
        );
        // The two doors change places, each with its own key; when one is missing or changed, the box asks for the values.
        const doors = drawer.getByTestId("edit-state-channel-add-doors");
        await doors.fill('[{"name":"back","key":"[redacted]"}]');
        expect(await channel("doors").innerText()).toContain(
          "doors.0.key holds [redacted], and it is not clear which value it stands for. Type the value to use.",
        );
        expect(await save.isDisabled()).toBe(true);
        await doors.fill('[{"name":"side","key":"[redacted]"}]');
        expect(await channel("doors").innerText()).toContain("doors.0.key holds [redacted]");
        expect(await save.isDisabled()).toBe(true);
        await doors.fill('[{"name":"side","key":"[redacted]"},{"name":"main","key":"[redacted]"}]');
        expect(await channel("doors").innerText()).toContain(
          "Kept as they are (hidden): doors.0.key, doors.1.key.",
        );
        await save.click();
        await page.getByTestId("edit-state-continue").click();
        const branch = page.locator('[data-testid="turn"][data-status="succeeded"]').last();
        await expect
          .poll(() => branch.innerText(), { timeout: 30_000 })
          .toContain("The gate opened, so did side");
        const runs = (await dev.api("/studio/v1/runs")) as { runs: { id: string }[] };
        expect(runs.runs).toHaveLength(2);
        const views = await Promise.all(
          runs.runs.map((run) => dev.api(`/studio/v1/runs/${run.id}`)),
        );
        const edited = views
          .map((view) => JSON.stringify(view))
          .find((view) => view.includes('"south"'))!;
        expect(edited).toContain("The gate opened, so did side");
        expect(edited).toContain("New title without quotes");
        expect(edited).not.toContain("Wrong code");
        expect(edited).not.toContain(OPENS);
        expect(edited).not.toContain(SIDE);
        expect(watched.errors).toEqual([]);
      } finally {
        await watched.context.close();
      }
    }, 150_000);
  },
);
