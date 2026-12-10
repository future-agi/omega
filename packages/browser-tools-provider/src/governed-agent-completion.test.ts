// The cumulative-facts lever and the one-repair-turn completion check, with a REAL Chromium and a REAL local
// HTTP server. The scripted model behaves like the failing vendor: it reads two pages, then answers only
// about the last one. Pure helpers are tested directly.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { answerDropsSteps, createGovernedBrowserAgent, numberedTaskSteps } from "./governed-agent.js";
import { resolveChromiumExecutablePath } from "./index.js";

const BROWSER = resolveChromiumExecutablePath() !== undefined;
let server: Server;
let origin = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/two" ? "<title>Two</title><h1>Second</h1><p>Born 1912.</p>" : "<title>One</title><h1>Example Domain</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const TASK = "Do these in order. 1) Open the first page and give the heading. 2) Open /two and give the year. Final answer: two short lines, one per step.";

describe("task step detection", () => {
  it("finds consecutive numbered steps and ignores other numbers", () => {
    expect(numberedTaskSteps(TASK)).toEqual([1, 2]);
    expect(numberedTaskSteps("Compute 3. 4 plus 5")).toEqual([]);
    expect(numberedTaskSteps("1) a 3) b")).toEqual([]);
    expect(numberedTaskSteps("just one step 1) only")).toEqual([]);
  });
  it("flags an answer with fewer lines than steps", () => {
    expect(answerDropsSteps(TASK, "Born 1912.")).toBe(true);
    expect(answerDropsSteps(TASK, "Example Domain\n1912")).toBe(false);
    expect(answerDropsSteps("no steps here", "x")).toBe(false);
  });
});

describe.skipIf(!BROWSER)("governed agent keeps every step of a multi-step task", () => {
  it("puts the pages read so far in each result, and repairs an answer that dropped step 1 exactly once", async () => {
    const seen: unknown[] = [];
    const model = scriptedModel({
      id: "scripted-dropper",
      turns: [
        { content: "", toolCalls: [{ id: "a", name: "browser_open", arguments: { url: `${origin}/` } }] },
        { content: "", toolCalls: [{ id: "b", name: "browser_open", arguments: { url: `${origin}/two` } }] },
        (request) => {
          seen.push(request.messages.filter((m) => m.role === "tool").map((m) => String(m.content)));
          return "Born 1912."; // drops step 1, like gemini-2.5-flash did
        },
        (request) => {
          // The repair turn is given the record of BOTH pages and the earlier answer.
          const prompt = JSON.stringify(request.messages);
          expect(prompt).toContain("Example Domain");
          expect(prompt).toContain("Born 1912");
          return "1) Example Domain\n2) 1912";
        }
      ]
    });
    const agent = createGovernedBrowserAgent({ model: model.id, allowedDomains: ["127.0.0.1"], browser: { screenshot: false } });
    try {
      const out = await agent.run(TASK, { providers: [model], maxTurns: 6 });
      expect(out.content).toBe("1) Example Domain\n2) 1912");
      // The second open's result already carries page one: the cumulative-facts block.
      const lastToolResults = JSON.stringify(seen[0]);
      expect(lastToolResults).toContain("pagesReadSoFar");
      expect(lastToolResults).toContain(`${origin}/two`);
      expect(lastToolResults).toContain("Example Domain");
    } finally {
      await agent.close();
    }
  }, 60_000);

  it("does not spend a repair turn when the first answer already covers every step", async () => {
    const calls: number[] = [];
    const model = scriptedModel({
      id: "scripted-complete",
      turns: [
        { content: "", toolCalls: [{ id: "a", name: "browser_open", arguments: { url: `${origin}/` } }] },
        (_r, c) => { calls.push(c.call); return "1) Example Domain\n2) 1912"; },
        (_r, c) => { calls.push(c.call); return "SHOULD NOT RUN"; }
      ]
    });
    const agent = createGovernedBrowserAgent({ model: model.id, allowedDomains: ["127.0.0.1"], browser: { screenshot: false } });
    try {
      const out = await agent.run(TASK, { providers: [model], maxTurns: 6 });
      expect(out.content).toBe("1) Example Domain\n2) 1912");
      expect(calls).toEqual([2]);
    } finally {
      await agent.close();
    }
  }, 60_000);
});
