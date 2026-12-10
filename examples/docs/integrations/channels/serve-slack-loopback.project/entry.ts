import "./worker-network-guard.ts";
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  agent, agentStep, createOmega, defineTool, defineWorkflow, inputStep, messageToText, outputStep, tool, toolStep,
  type AskAgentResult, type JsonValue, type ModelRequest, type ModelResponse
} from "@omega/core";
import { functionModel, NetworkBlockedError } from "@omega/core/testing";

export const firstQuestion = "Is the report ready?";
/** The question that makes the Planner ask the Reviewer, when the Reviewer is on the desk's team. */
export const teamQuestion = "Ask the Reviewer to check the report.";
export const notOnTeam = "Planner: The Reviewer is not on the Desk team. Add it in Studio or run: omega team add reviewer --entry desk";

export const sections = [
  "Section 1. Scope: the report covers the third quarter.",
  "Section 2. Totals: revenue is 120, costs are 80, profit is 40.",
  "Section 3. Sign-off: the figures match the ledger."
];

/** The pause between sections, in ms. Set TEAM_ROOM_REVIEW_STEP_MS; the served demo defaults to 4000. */
export const reviewStepMs = () => Number(process.env.TEAM_ROOM_REVIEW_STEP_MS ?? "4000");

export const readSection = defineTool({
  name: "read_section",
  description: "Read one section of the report, numbered from 1.",
  inputSchema: { type: "object", properties: { section: { type: "number" } }, required: ["section"] },
  execute: async (input, { signal }) => {
    const text = sections[Number((input as { section?: unknown }).section) - 1];
    if (text === undefined) throw new Error(`The report has sections 1 to ${sections.length}`);
    await delay(reviewStepMs(), undefined, signal === undefined ? {} : { signal }); // (1)
    return text;
  }
});

const textOf = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content));
const userTexts = (request: ModelRequest) => request.messages.filter(m => m.role === "user").map(m => messageToText(m));

const faultMarker = "[fixture fault] The report generator stopped";

type Turn = ModelResponse | string | ((request: ModelRequest) => Promise<string>);
const deskTurns: Turn[] = [
  async () => {
    // An aborted signal prevents outbound traffic even if the worker guard is absent.
    await assert.rejects(fetch("https://example.invalid/", { signal: AbortSignal.abort() }), NetworkBlockedError);
    return "Planner: The report is ready.";
  },
  {
    content: [
      { type: "text", text: "Here is report.txt." },
      {
        type: "file", filename: "report.txt", mimeType: "text/plain",
        data: Buffer.from("team room report\n").toString("base64")
      }
    ]
  },
  async ({ signal }) => {
    const marker = process.env.SERVE_SLACK_LOOPBACK_MODEL_STARTED;
    if (marker === undefined) throw new Error("Missing the held model call's marker path");
    await writeFile(marker, "running\n");
    await delay(45_000, undefined, signal === undefined ? {} : { signal });
    throw new Error("Expected the fixture run to be cancelled");
  },
  "The desk is open.",
  // The report generator's fault: the Planner reports it as a marker, and compose_reply fails on it, so the failure is a tool failure.
  faultMarker,
  "Planner: The report is ready after the retry.",
  {
    // Eleven files, one over the ten a reply sends: the Slack thread gets a not-attached notice for the last one.
    content: [
      { type: "text", text: "Here are the parts." },
      ...Array.from({ length: 11 }, (_, index) => ({
        type: "file" as const, filename: `f${index}.txt`, mimeType: "text/plain",
        data: Buffer.from(`part ${index}\n`).toString("base64")
      }))
    ]
  },
  async ({ signal }) => {
    // Runs while a stop is requested without cancelling: it finishes once the release file exists.
    const started = process.env.SERVE_SLACK_LOOPBACK_HELD_STARTED;
    const release = process.env.SERVE_SLACK_LOOPBACK_HELD_RELEASE;
    if (started === undefined || release === undefined) throw new Error("Missing the held run's marker paths");
    await writeFile(started, "running\n");
    for (;;) {
      if (await access(release).then(() => true, () => false)) return "Planner: The first held request finished.";
      await delay(50, undefined, signal === undefined ? {} : { signal });
    }
  },
  "Planner: The queued request ran once after the resume.",
  "Planner: The redelivered request ran once."
];
let deskCalls = 0;

/** The Planner: the desk's questions play in order; the team question asks the Reviewer when ask_agent is offered. */
export const plannerModel = functionModel({
  id: "slack-loopback-planner",
  respond: async (request: ModelRequest): Promise<ModelResponse | string> => {
    if (userTexts(request).includes(teamQuestion)) {
      const result = request.messages.filter(message => message.role === "tool").at(-1);
      if (result === undefined) {
        if (!(request.tools ?? []).some(offered => offered.name === "ask_agent")) return notOnTeam; // (1)
        return { content: "", toolCalls: [{ id: "ask-1", name: "ask_agent", arguments: { agent: "reviewer", request: "Please verify the report." } }] };
      }
      // The ask_agent result names who took the ask and the run it ran as: the pickup line comes from it.
      const asked = JSON.parse(textOf(result.content)) as AskAgentResult;
      if (asked.status !== "done" || asked.runId === undefined) return notOnTeam;
      return `${asked.agent.name} picked up ${result.toolCallId ?? "ask-1"}\nPlanner: ${asked.answer}`;
    }
    const turn = deskTurns[deskCalls++];
    if (turn === undefined) throw new Error("The desk's Planner has no more scripted turns");
    return typeof turn === "function" ? await turn(request) : turn;
  }
});

/** The Reviewer: answers the desk's draft check at once; an ask reads each section (pausing between them), then answers. */
export const reviewerModel = functionModel({
  id: "slack-loopback-reviewer",
  respond: (request: ModelRequest) => {
    if (userTexts(request)[0]?.startsWith(firstQuestion)) return "Reviewer: I verified the report.";
    const read = request.messages.filter(message => message.role === "tool").length;
    if (read < sections.length) {
      return { content: "", toolCalls: [{ id: `read-${read + 1}`, name: "read_section", arguments: { section: read + 1 } }] };
    }
    const steered = userTexts(request).some(text => text.startsWith("[steer from"));
    return steered ? "I verified the report. Totals checked as asked." : "I verified the report.";
  }
});
const planner = agent({
  id: "planner", name: "Planner", model: plannerModel.id, instructions: "Respond to the report request.", memory: false
});
// `from: "none"`: the Reviewer takes asks only once a person adds it to the desk's team (omega team add, or Studio).
const reviewer = agent({
  id: "reviewer", name: "Reviewer", model: reviewerModel.id, instructions: "Review the report, then answer.", memory: false,
  tools: [readSection], askPolicy: { from: "none" } // (1)
});

export const app = createOmega({ agents: [planner, reviewer], providers: [plannerModel, reviewerModel] });
const respond = tool({
  name: "compose_reply", description: "Add the Reviewer's check to the Planner's first reply; pass any other reply through.",
  inputSchema: { type: "object", properties: { input: { type: "string" }, draft: {} }, required: ["input", "draft"] },
  execute: async ({ input, draft }, { signal }) => {
    if (typeof input !== "string") throw new Error("Expected a Slack message as text");
    if (draft === faultMarker) throw new Error("The report generator stopped on a fixture fault");
    if (input !== firstQuestion) return draft as JsonValue;
    const review = await app.run("reviewer", `${input}\n${String(draft)}`, signal === undefined ? {} : { signal });
    return `${String(draft)} ${review.content}`;
  }
});

export const workflow = defineWorkflow({
  id: "desk", name: "Desk",
  steps: [
    inputStep("input"),
    agentStep("planner", planner),
    toolStep("answer", respond, { arguments: { input: "{{input}}", draft: "{{nodes.planner.content}}" }, failOnError: true }),
    outputStep("final", { inputFrom: "nodes.answer.content" })
  ]
});
