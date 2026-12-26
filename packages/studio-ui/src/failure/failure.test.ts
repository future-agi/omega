// The failure card's words (STUDIO-10X §6.9): a cause is named only when the error states it; Retry this step replays
// from the checkpoint before the failed step; its one-line preview comes only from the server's dry run.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioForkPlan } from "@omega/studio-protocol/client";
import { credentialsNext, failureCause, failureDisplayText, modelOf, providerName, variableNext, waitSecondsOf } from "./failure-cause.js";
import { errorLine } from "../graph/node-preview.js";
import { onlyModel } from "../add-model/useEntryModel.js";
import { pendingRetry, retriesNewCode, retryCheckpoint, retryPlanLine } from "./retry-plan.js";
import { givenText } from "./FailureCard.js";
import { stepReason } from "../interrupts/decision-words.js";
import { newestRunOf } from "../input/useAgentLastInput.js";

describe("failureCause", () => {
  it("a call without a known end: names it, and says beside Retry what that can do, without the ids of the journal", () => {
    // Core's words: an agent's step (runtime.ts) names the tool, a tool step (workflow-tool-node-journal.ts) does not.
    const refused = "Durable tool step tool-46a2ebcb-1 is started; its external effect is indeterminate, so Omega will not execute it again.";
    const words = `${refused} The step is a call of place_order, and no saved result says how it ended. Check whether it took effect, then start a new run and tell the agent what you found.`;
    const agent = failureCause(words, "agent");
    expect(agent.kind).toBe("open-call");
    expect(agent.headline).toBe("Omega was cut off in the middle of a call and does not know how it ended.");
    expect(agent.next).toBe("Then tell the agent what you found. Retry can run place_order a second time, and the calls before it.");
    expect(failureDisplayText(words, agent)).toBe("place_order may have gone through. Check there first.");
    const step = failureCause(refused, "tool");
    expect(step.next).toBe("If it did not, start a new run: Retry stops at this call again.");
    expect(failureDisplayText(refused, step)).toBe("The call may have gone through. Check there first.");
    expect(failureCause("Durable tool step tool-1 previously succeeded with tool-result media", "tool").kind).toBe("tool");
  });

  it("missing credentials: Studio's own sentence, which names the variables to set, is shown as written", () => {
    const error = "vertex:gemini-3.5-flash needs Google credentials, and none were found: set OMEGA_VERTEX_CREDS or OMEGA_VERTEX_SA or " +
      "GOOGLE_APPLICATION_CREDENTIALS to a service-account key file, then run it again.";
    const cause = failureCause(error, "agent");
    expect(cause).toMatchObject({ kind: "credentials", credentials: "missing", model: "vertex:gemini-3.5-flash" });
    expect(cause.headline).toBe("vertex:gemini-3.5-flash could not be reached with the credentials this machine has.");
    expect(failureDisplayText(error, cause)).toBe(error);
    expect(failureDisplayText(error, cause)).not.toContain("refused");
    expect(failureCause("Vertex credentials are required; set one of GOOGLE_APPLICATION_CREDENTIALS.", "agent").credentials).toBe("missing");
    // The Support sample's (packages/studio/samples/support-desk/entries/house-model.ts).
    expect(failureCause("vertex:gemini-3.5-flash needs model credentials, and none were found: set ANTHROPIC_API_KEY, OPENAI_API_KEY, or ...", "agent"))
      .toMatchObject({ kind: "credentials", credentials: "missing", model: "vertex:gemini-3.5-flash" });
  });

  it("refused credentials: one sentence naming the provider and its own short reason, never its raw response; the node's model when the error names none", () => {
    // The live refusal (a well-formed key for a project that does not exist): it names no model.
    const raw = 'vertex token exchange failed: 400 {"error":"invalid_grant","error_description":"Invalid grant: account not found"}';
    const cause = failureCause(raw, "agent", "vertex:gemini-3.5-flash");
    expect(cause).toMatchObject({ kind: "credentials", credentials: "refused", model: "vertex:gemini-3.5-flash" });
    expect(cause.headline).toBe("vertex:gemini-3.5-flash could not be reached with the credentials this machine has.");
    const shown = failureDisplayText(raw, cause);
    expect(shown).toBe("Google refused the credentials Studio found on this machine (Invalid grant: account not found).");
    for (const piece of ["{", "invalid_grant\"", "error_description", "400"]) expect(shown).not.toContain(piece);
    // No reason in the body: the sentence alone. No model anywhere: "The model" and "The provider".
    const bare = failureCause("Request failed with status 401 Unauthorized", "agent");
    expect(bare).toMatchObject({ kind: "credentials", credentials: "refused", headline: "The model could not be reached with the credentials this machine has." });
    expect(failureDisplayText("Request failed with status 401 Unauthorized", bare)).toBe("The provider refused the credentials Studio found on this machine.");
    // The error's own model wins over the node's.
    expect(failureCause('openai:gpt-5 failed: 401 {"error":{"message":"Incorrect API key provided"}}', "agent", "vertex:gemini-3.5-flash").model).toBe("openai:gpt-5");
    expect(failureDisplayText('openai:gpt-5 failed: 401 {"error":{"message":"Incorrect API key provided"}}',
      failureCause('openai:gpt-5 failed: 401 {"error":{"message":"Incorrect API key provided"}}', "agent"))).toBe("OpenAI refused the credentials Studio found on this machine (Incorrect API key provided).");
  });

  it("a key the provider turned down, in core's own sentence: the card offers another key, and shows the sentence as written", () => {
    const error = "OpenAI refused the key (401: Incorrect API key provided). Set OPENAI_API_KEY to a valid key and run again. See https://docs.futureagi.com/x.";
    const cause = failureCause(error, "agent", "openai:gpt-5");
    expect(cause).toMatchObject({ kind: "credentials", credentials: "refused", model: "openai:gpt-5", headline: "openai:gpt-5 could not be reached with the credentials this machine has." });
    expect(failureDisplayText(error, cause)).toBe(error);
    expect(failureCause("Anthropic refused the key (403). Set ANTHROPIC_API_KEY to a valid key and run again.", "agent").credentials).toBe("refused");
    // A tool that says the same of its own service, and a locksmith's order, are no matter of the model's key.
    expect(failureCause("CRM refused the key (401: expired).", "tool").kind).toBe("tool");
    expect(failureCause("The customer refused the key (4011) for flat 3.", "agent").kind).toBe("step");
  });

  it("a key added from the card before the retry's plan is in runs the retry once the plan is in, never nothing", () => {
    expect(pendingRetry(false, "ready", false)).toBe("none");
    expect(pendingRetry(true, "loading", false)).toBe("wait");
    expect(pendingRetry(true, "ready", true)).toBe("wait");
    expect(pendingRetry(true, "ready", false)).toBe("run");
    // A plan the server refused: no retry starts (the card says why), and the ask is dropped.
    expect(pendingRetry(true, "refused", false)).toBe("drop");
    expect(pendingRetry(true, "unavailable", false)).toBe("drop");
  });

  it("says what to do next: Add a model when omega dev can take a key here, else set the key and Retry", () => {
    expect(credentialsNext(true)).toBe("Add a model, and this step runs again: the steps before it are reused.");
    expect(credentialsNext(false)).toBe("Set the model's key for omega dev, then press Retry this step: the steps before it are reused.");
    expect(credentialsNext(false, true))
      .toBe("Whoever runs this deployment sets the model's key in its environment and deploys again. Then press Retry this step: the steps before it are reused.");
    expect(failureCause("HTTP 403 Forbidden", "agent").next).toBe(credentialsNext(false));
  });

  it("a key of another service that a step needs: its name, never the model", () => {
    for (const error of [
      "Adapter execution failed: ValueError: No API key provided. Set the SEARCH_API_KEY environment variable.",
      "Adapter execution failed: KeyError: 'SEARCH_API_KEY'",
      "Agent execution failed: Error: SEARCH_API_KEY is not set (steps/search.mjs:12). The whole error is in the terminal of omega dev.",
      "Did not find search_api_key, please add an environment variable `SEARCH_API_KEY` which contains it, or pass `search_api_key` as a named parameter.",
      "The api_key client option must be set either by passing api_key to the client or by setting the SEARCH_API_KEY environment variable",
      "Missing required environment variable: SEARCH_API_KEY", "SEARCH_API_KEY environment variable not set", "SEARCH_API_KEY must be set"
    ]) {
      for (const kind of ["agent", "tool"]) {
        const cause = failureCause(error, kind);
        expect(cause, `${kind}: ${error}`).toMatchObject({ kind: "variable", variable: "SEARCH_API_KEY", headline: "This step needs SEARCH_API_KEY and does not have it." });
        expect(cause.credentials).toBeUndefined();
        expect(failureDisplayText(error, cause)).toBe(error);
      }
    }
    // A model provider's own key stays the model's, also beside another one.
    for (const error of ["Agent execution failed: Error: OPENAI_API_KEY is not set (agent.mjs:3)", "No API key provided. Set the ANTHROPIC_API_KEY environment variable."]) {
      expect(failureCause(`${error} no api key`, "agent").kind, error).toBe("credentials");
    }
    // Core's sentences for a provider that the project declares, whatever its variable is called.
    expect(failureCause("No API key for house. Set HOUSE_LLM_KEY and run again. See https://docs.futureagi.com/x.", "agent")).toMatchObject({ kind: "credentials", credentials: "missing" });
    expect(failureCause("house refused the key (401). Set HOUSE_LLM_KEY to a valid key and run again.", "agent")).toMatchObject({ kind: "credentials", credentials: "refused" });
    expect(failureCause("house:small needs HOUSE_LLM_KEY: no api key", "agent")).toMatchObject({ kind: "credentials", model: "house:small" });
  });

  it("a key of another service that is there and was refused is not called missing, and not the model's", () => {
    for (const error of ["search answered 401 Unauthorized: check SEARCH_API_KEY", "Invalid API key: set SEARCH_API_KEY to a valid key", "CRM refused the key (401: expired). Set CRM_API_KEY to a valid key."]) {
      const cause = failureCause(error, "tool");
      expect(cause, error).toMatchObject({ kind: "tool", headline: undefined, next: undefined });
    }
    expect(failureCause("search answered 401 Unauthorized: check SEARCH_API_KEY", "agent")).toMatchObject({ kind: "step", headline: undefined });
    // A field of the step's own data is no variable.
    expect(failureCause("KeyError: 'PRIMARY_KEY'", "agent").kind).toBe("step");
    expect(failureCause("KeyError: 'order_token'", "agent").kind).toBe("step");
  });

  it("says where a variable goes by where the entry comes from, and never to press a Retry that is not there", () => {
    const retry = "Then press Retry this step: the steps before it are reused.", again = "Then send it again.";
    expect(variableNext("SEARCH_API_KEY")).toBe(`Set SEARCH_API_KEY in the shell where you start omega dev and start it again. ${retry}`);
    expect(variableNext("SEARCH_API_KEY", { module: "./entries/support.ts", canRetry: false })).toBe(`Set SEARCH_API_KEY in the shell where you start omega dev and start it again. ${again}`);
    expect(variableNext("SEARCH_API_KEY", { module: "./langgraph.json", canRetry: false }))
      .toBe(`Set SEARCH_API_KEY in the shell where you start omega dev, add "SEARCH_API_KEY": "" to "env" in langgraph.json, or the line SEARCH_API_KEY= to the file that "env" names, and start it again. ${again}`);
    expect(variableNext("SEARCH_API_KEY", { module: "omega:python-discovery" }))
      .toBe(`Load SEARCH_API_KEY in the project, for example from a .env file, or add "SEARCH_API_KEY": "" to "env" in langgraph.json when the project has one. Of the keys in your shell only the model providers' ones reach this agent by themselves. ${retry}`);
    expect(variableNext("SEARCH_API_KEY", { module: "./langgraph.json", deployment: true, canRetry: false }))
      .toBe(`Whoever runs this deployment sets SEARCH_API_KEY in its environment and deploys again. ${again}`);
    expect(credentialsNext(false, false, false)).toBe("Set the model's key for omega dev, then send it again.");
    expect(credentialsNext(false, true, false)).toBe(`Whoever runs this deployment sets the model's key in its environment and deploys again. ${again}`);
  });

  it("never reads a status code as a model id", () => {
    expect(modelOf("status:400 code:403")).toBeUndefined();
    expect(modelOf("vertex:gemini-3.5-flash failed")).toBe("vertex:gemini-3.5-flash");
    expect(providerName("vertex:gemini-3.5-flash")).toBe("Google");
  });

  // Found live (S1-FIX r5, OpenRouter): the headline said "openrouter:google could not be reached", cut at the "/".
  it("names a model whole: a vendor path, a location and a variant are part of its id; a sentence's colon is not", () => {
    const refused = 'Model provider openrouter:google/gemini-3.5-flash failed: 401 {"error":{"message":"User not found.","code":401}}';
    expect(modelOf(refused)).toBe("openrouter:google/gemini-3.5-flash");
    expect(modelOf("vertex:gemini-3.5-flash@global failed")).toBe("vertex:gemini-3.5-flash@global");
    expect(modelOf("openrouter:google/gemini-3.5-flash:free failed: 429")).toBe("openrouter:google/gemini-3.5-flash:free");
    expect(modelOf("vertex:gemini-3.5-flash needs Google credentials, and none were found: set OMEGA_VERTEX_CREDS")).toBe("vertex:gemini-3.5-flash");
    expect(modelOf("the call to openai:gpt-5.")).toBe("openai:gpt-5");
    expect(modelOf("Request to https://openrouter.ai/api/v1 failed: 401")).toBeUndefined();
    const cause = failureCause(refused, "agent", "vertex:gemini-3.5-flash");
    expect(cause).toMatchObject({ kind: "credentials", credentials: "refused", model: "openrouter:google/gemini-3.5-flash" });
    expect(cause.headline).toBe("openrouter:google/gemini-3.5-flash could not be reached with the credentials this machine has.");
    expect(failureDisplayText(refused, cause)).toBe("OpenRouter refused the credentials Studio found on this machine (User not found).");
    expect(providerName(undefined)).toBe("The provider");
  });

  it("names an entry's one model for a refusal whose error and node name none; never guesses among several", () => {
    const need = { model: "vertex:gemini-3.5-flash", models: [{ model: "vertex:gemini-3.5-flash", provider: "vertex", ready: true }] };
    expect(onlyModel(need)).toBe("vertex:gemini-3.5-flash");
    expect(onlyModel({ ...need, models: [...need.models, { model: "vertex:gemini-3.5-flash", provider: "vertex", ready: true }] })).toBe("vertex:gemini-3.5-flash");
    expect(onlyModel({ ...need, models: [...need.models, { model: "openai:gpt-5", provider: "openai", ready: false }] })).toBeUndefined();
    expect(onlyModel({ model: null, models: [] })).toBeUndefined();
    // An older server without `models`: its one named model.
    expect(onlyModel({ model: "vertex:gemini-3.5-flash" })).toBe("vertex:gemini-3.5-flash");
    const raw = 'vertex token exchange failed: 400 {"error":"invalid_grant","error_description":"Invalid grant: account not found"}';
    expect(failureCause(raw, "agent", onlyModel(need)).headline).toBe("vertex:gemini-3.5-flash could not be reached with the credentials this machine has.");
  });

  it("the map's error line says it as the card does: a refusal is the sentence, a missing key the sentence as written", () => {
    const step = (error: string) => ({ nodeId: "draft", kind: "agent", status: "failed", error }) as unknown as Parameters<typeof errorLine>[0];
    const raw = 'vertex token exchange failed: 400 {"error":"invalid_grant","error_description":"Invalid grant: account not found"}';
    expect(errorLine(step(raw), "vertex:gemini-3.5-flash")?.full).toBe("Google refused the credentials Studio found on this machine (Invalid grant: account not found).");
    expect(errorLine(step("The CRM is unreachable (scripted failure)."))?.full).toBe("The CRM is unreachable (scripted failure).");
  });

  it("names a rate limit and the wait it asked for", () => {
    const cause = failureCause("429 Too Many Requests: retry after 20s", "agent");
    expect(cause).toMatchObject({ kind: "rate-limit", waitSeconds: 20, headline: "The provider asked to wait 20 s." });
    expect(waitSecondsOf("RESOURCE_EXHAUSTED, try again in 7 seconds")).toBe(7);
    expect(waitSecondsOf("quota exceeded")).toBeUndefined();
  });

  it("names a timeout and code that no longer loads", () => {
    expect(failureCause("The operation timed out after 60000 ms", "agent").kind).toBe("timeout");
    expect(failureCause("support.ts no longer loads: SyntaxError at line 12", "tool").kind).toBe("code");
  });

  it("never names a model's key or rate limit from a tool's words, or from a number in a step's data", () => {
    const none = { headline: undefined, next: undefined, waitSeconds: undefined };
    for (const error of [
      "EACCES: permission denied, open '/tmp/outbox/refund-note.txt'", "lookup_order: no order A-403", "Order 401 was not found",
      "path escapes the sandbox (unauthorized path)", "a refund of 429 USD is more than that", "There is no order A-429."
    ]) {
      expect(failureCause(error, "tool"), error).toEqual({ kind: "tool", ...none });
      expect(failureCause(error, "agent"), error).toEqual({ kind: "step", ...none });
    }
    // A tool's 401 from its own service is the tool's error, not the model's key.
    expect(failureCause("CRM replied 401 Unauthorized", "tool").kind).toBe("tool");
    expect(failureCause("429 Too Many Requests from the CRM", "tool").kind).toBe("tool");
  });

  it("reads a provider's own phrasing on a model step", () => {
    expect(failureCause("Vertex credentials are required; set one of GOOGLE_APPLICATION_CREDENTIALS.", "agent").kind).toBe("credentials");
    expect(failureCause('{"error":{"code":403,"message":"Permission denied on resource","status":"PERMISSION_DENIED"}}', "agent").kind).toBe("credentials");
    expect(failureCause("HTTP 403 Forbidden", "decision").kind).toBe("credentials");
    expect(failureCause("Incorrect API key provided", "agent").kind).toBe("credentials");
    expect(failureCause("status: 429, retry after 5s", "agent")).toMatchObject({ kind: "rate-limit", waitSeconds: 5 });
    expect(failureCause("Invalid timeout value", "tool").kind).toBe("tool");
    expect(failureCause("SyntaxError: Unexpected token } in JSON at position 4", "tool").kind).toBe("tool");
  });

  it("names nothing it is not told: a tool's own error stays the tool's", () => {
    expect(failureCause("The CRM is unreachable (scripted failure).", "tool")).toEqual({ kind: "tool", headline: undefined, next: undefined, waitSeconds: undefined });
    expect(failureCause(undefined, "agent").kind).toBe("step");
    expect(modelOf("no model named here")).toBeUndefined();
  });
});

const checkpoint = (id: string, phase: string, next: string[]): StudioCheckpoint => ({ id, phase, nextNodeIds: next, completedNodeIds: [] }) as unknown as StudioCheckpoint;

describe("Retry this step", () => {
  it("replays from the checkpoint that was about to run the failed step", () => {
    const list = [checkpoint("c1", "after_superstep", ["assist"]), checkpoint("c2", "after_superstep", ["sync"]), checkpoint("c3", "failed", [])];
    expect(retryCheckpoint(list, "sync")?.id).toBe("c2");
    expect(retryCheckpoint([checkpoint("c3", "failed", [])], "sync")?.id).toBe("c3");
  });

  it("says what is reused, what runs again and what is not undone, in the nodes' words", () => {
    const plan = {
      kind: "replay", runId: "r", checkpointId: "c2", step: 3, editedNodeIds: [], inheritedNodeIds: ["input", "assist", "export"],
      reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["sync"], wasFrontier: ["sync"], willRun: ["sync", "final"], nowUnreachable: [],
      inheritedDecisions: [], droppedDecisions: [{ nodeId: "assist", bag: "workflowApprovals", key: "k" }],
      drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: ["sandbox files", "outside services", "memory", "model sampling"]
    } as unknown as StudioForkPlan;
    const names: Record<string, string> = { assist: "Assist", export: "Export report", sync: "Sync to CRM", final: "Answer" };
    expect(retriesNewCode(plan)).toBe(false);
    const drifted = (nodeIds: string[]) => ({ ...plan, drift: { status: "warn", reason: "sync.ts changed", nodeIds, acknowledged: false } }) as unknown as StudioForkPlan;
    expect(retriesNewCode(drifted(["sync"]))).toBe(true);
    // Changed code in a step the retry reuses keeps its old result: the button does not promise new code.
    expect(retriesNewCode(drifted(["assist", "sync"]))).toBe(false);
    expect(retriesNewCode(drifted([]))).toBe(false);
    expect(retryPlanLine(drifted(["assist"]), (id) => names[id] ?? id)).toContain("Your code changed since this turn (sync.ts changed).");
    expect(retryPlanLine(plan, (id) => names[id] ?? id)).toBe(
      "Reuses Assist and Export report (no new calls for them). Runs Sync to CRM again, then can run Answer. Asks you again at Assist. " +
      "Not undone: sandbox files, outside services, memory."
    );
  });
});

describe("what a failed step was given", () => {
  it("reads a tool result it was handed as what that tool returned, never its id, name or timing", () => {
    const envelope = { id: "tool_call_7ff9deab-1234-5678", name: "export_report", ok: true, content: '{"report":"refund-note.txt"}', metadata: { durationMs: 3 } };
    const text = givenText(envelope);
    expect(text).toBe("report: refund-note.txt");
    expect(text).not.toMatch(/tool_call_|durationMs|export_report/);
    expect(givenText({ id: "t", name: "x", ok: true, content: { report: "a.txt" } })).toBe('{\n  "report": "a.txt"\n}');
    expect(givenText({ order: "A-1001" })).toBe('{\n  "order": "A-1001"\n}');
  });
});

describe("a decision card's reason and a no-schema agent's last input", () => {
  it("shows an approval or wait step's own reason, never the runtime's generic words or a tool's tag", () => {
    expect(stepReason({ kind: "approval", reason: "Check the answer before it goes out." })).toBe("Check the answer before it goes out.");
    expect(stepReason({ kind: "approval", reason: "Workflow approval is required." })).toBeUndefined();
    expect(stepReason({ kind: "wait", reason: "Workflow is waiting for external input." })).toBeUndefined();
    expect(stepReason({ kind: "tool", reason: "destructive" })).toBeUndefined();
  });

  it("finds the agent's newest run among the conversation's runs", () => {
    const runs = { a: { entryId: "slow-steps", threadId: "t1", updatedAt: "2026-10-17T10:00:00Z" },
      b: { entryId: "slow-steps", threadId: "t1", updatedAt: "2026-10-17T11:00:00Z" },
      c: { entryId: "router", threadId: "t1", updatedAt: "2026-10-17T12:00:00Z" } };
    expect(newestRunOf(runs, "slow-steps", "t1")).toBe("b");
    expect(newestRunOf(runs, "support", "t1")).toBeUndefined();
  });
});
