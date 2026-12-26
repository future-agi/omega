// A LangGraph graph in Python that asks a person, end to end against the BUILT `omega dev`: an untouched answer box sends
// nothing, a wrong name in Update is said and the question stays open, and the right answer goes on. No outside model. It needs
// a Python environment with langgraph and langgraph-checkpoint-sqlite: LANGGRAPH_STATELESS_VENV.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  openEntry,
  STUDIO_SELECTORS as S,
  startRun,
  waitForRunStatus,
} from "../src/testing/page-objects.js";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const VENV = process.env.LANGGRAPH_STATELESS_VENV ?? "";
const CLAIMS = `from typing import TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt


class State(TypedDict, total=False):
    claim: str
    payout: int
    decision: str


def review(state):
    return {"decision": str(interrupt({"question": f"Pay {state.get('payout')} for {state['claim']}?"}))}


def write(state):
    return {"claim": f"{state['claim']}: {state['decision']}, {state.get('payout')}"}


builder = StateGraph(State)
builder.add_node("review", review)
builder.add_node("write", write)
builder.add_edge(START, "review")
builder.add_edge("review", "write")
builder.add_edge("write", END)
claims = builder.compile()
`;

describe.skipIf(VENV === "").each(e2eEngines())(
  "a graph's question in %s (built omega dev)",
  (engine) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    beforeAll(async () => {
      ws = await workspace(`graph-answer-${engine}`);
      const project = path.join(ws.dir, "claims");
      mkdirSync(project);
      writeFileSync(path.join(project, "claims.py"), CLAIMS);
      writeFileSync(
        path.join(project, "langgraph.json"),
        JSON.stringify({ dependencies: ["."], graphs: { claims: "./claims.py:claims" } }),
      );
      symlinkSync(VENV, path.join(project, ".venv"));
      dev = await startDev(project, ws.env);
      browser = await launchEngine(engine, ws.env);
    }, 120_000);
    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it("takes no answer that nobody typed, and says a wrong name before the run ends over it", async () => {
      const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector(S.entriesHome);
        await openEntry(page, "claims");
        await startRun(page, { claim: "C-302", payout: 9500 });
        await waitForRunStatus(page, "waiting");
        const send = page.locator('[data-testid="decision-answer"]').first();
        await send.click();
        await expect
          .poll(() => page.locator('[data-testid="answer-problems"]').first().textContent())
          .toContain("Type an answer");
        await page.locator('[data-testid="answer-raw"]').first().fill("approve");
        const update = page.locator('[data-testid="command-update-object"]').first();
        await update.fill('{"payuot": 5000}');
        await send.click();
        await expect
          .poll(() => page.locator('[data-testid="command-problem"]').first().textContent())
          .toBe("This graph's state has no payuot. It has claim, payout, decision.");
        await waitForRunStatus(page, "waiting");
        await update.fill('{"payout": 5000}');
        await send.click();
        await waitForRunStatus(page, "succeeded");
        await expect
          .poll(() => page.locator('[data-testid="turn"]').last().textContent())
          .toContain("C-302: approve, 5000");
      } finally {
        await context.close();
      }
    }, 90_000);
  },
);
