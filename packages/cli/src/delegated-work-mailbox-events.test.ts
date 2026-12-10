import { describe, expect, it } from "vitest";
import {
  createDelegatedWorkMailboxWorkerEventStreamParser,
  delegatedWorkInteractiveTurnDefaultIntent,
  delegatedWorkMailboxWorkerEventLinePayload
} from "./delegated-work-mailbox-events.js";

describe("delegated-work mailbox worker event parser", () => {
  it("extracts prefixed event payloads without matching command-like text", () => {
    expect(delegatedWorkMailboxWorkerEventLinePayload("  OMEGA_TURN: {\"kind\":\"progress\"}", ["OMEGA_TURN"])).toEqual({
      prefix: "OMEGA_TURN",
      payload: "{\"kind\":\"progress\"}"
    });
    expect(delegatedWorkMailboxWorkerEventLinePayload("OMEGA_TURNED {\"kind\":\"progress\"}", ["OMEGA_TURN"])).toBeUndefined();
  });

  it("parses streamed worker question events across chunks", async () => {
    const delivered: string[] = [];
    const parser = createDelegatedWorkMailboxWorkerEventStreamParser([], async (event) => {
      delivered.push(`${event.kind}:${String(event.content)}`);
    });

    await parser.onChunk("stdout", "noise\nOMEGA_TURN: {\"kind\":\"question\",\"content\":\"Need API key?\",\"contextRefs\":\"ctx-a,ctx-b\"");
    await parser.onChunk("stdout", ",\"metadata\":{\"lane\":\"review\"}}\n");
    await parser.close();

    expect(delivered).toEqual(["question:Need API key?"]);
    expect(parser.errors).toEqual([]);
    expect(parser.events).toHaveLength(1);
    expect(parser.events[0]).toMatchObject({
      kind: "question",
      content: "Need API key?",
      contextRefs: ["ctx-a", "ctx-b"],
      source: "stdout",
      lineNumber: 2,
      index: 1,
      prefix: "OMEGA_TURN"
    });
    expect(parser.events[0]?.metadata).toMatchObject({
      lane: "review",
      workerEmitted: true,
      workerEventProtocol: "omega-worker-event-line/v0"
    });
  });

  it("maps interactive turn kinds to default mailbox intents", () => {
    expect(delegatedWorkInteractiveTurnDefaultIntent("question")).toBe("request");
    expect(delegatedWorkInteractiveTurnDefaultIntent("result")).toBe("response");
    expect(delegatedWorkInteractiveTurnDefaultIntent("review")).toBe("approval");
  });
});
