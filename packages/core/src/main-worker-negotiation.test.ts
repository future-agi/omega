import { describe, expect, it } from "vitest";
import {
  OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL,
  commitmentFromOmegaMainWorkerNegotiation,
  createOmegaMainWorkerNegotiation,
  isOmegaMainWorkerNegotiation,
  parseOmegaMainWorkerNegotiation,
  summarizeOmegaMainWorkerNegotiation,
  type AgentNegotiationMove,
  type AgentNegotiationMoveKind,
  type JsonObject
} from "./index.js";

const MAIN = { id: "main" };
const WORKER = { id: "worker" };

function move(
  kind: AgentNegotiationMoveKind,
  from: "main" | "worker",
  secs: number,
  over: Partial<AgentNegotiationMove> = {}
): AgentNegotiationMove {
  return {
    id: `m-${secs}`,
    from: from === "main" ? MAIN : WORKER,
    to: from === "main" ? WORKER : MAIN,
    kind,
    timestamp: `2026-06-02T00:00:${String(secs).padStart(2, "0")}.000Z`,
    ...over
  };
}

describe("createOmegaMainWorkerNegotiation", () => {
  it("settles offer -> accept into an agreement with the offered terms", () => {
    const moves = [
      move("ask", "worker", 1, { message: "what scope?" }),
      move("offer", "main", 2, { terms: { scope: "fix calc.py", maxCommands: 20 } as JsonObject }),
      move("accept", "worker", 3)
    ];
    const n = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves, taskId: "t1" });
    expect(n.protocol).toBe(OMEGA_MAIN_WORKER_NEGOTIATION_PROTOCOL);
    expect(n.status).toBe("agreed");
    expect(n.agreedTerms).toEqual({ scope: "fix calc.py", maxCommands: 20 });
    expect(n.rounds).toBe(1);
    expect(n.moveCount).toBe(3);
    expect(n.byKind).toMatchObject({ ask: 1, offer: 1, accept: 1 });
  });

  it("prefers explicit terms on the accept move", () => {
    const moves = [
      move("offer", "main", 1, { terms: { budget: 10 } as JsonObject }),
      move("accept", "worker", 2, { terms: { budget: 8 } as JsonObject })
    ];
    const n = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves });
    expect(n.status).toBe("agreed");
    expect(n.agreedTerms).toEqual({ budget: 8 });
  });

  it("counts counter rounds and resolves the latest accepted offer", () => {
    const moves = [
      move("offer", "main", 1, { terms: { budget: 10 } as JsonObject }),
      move("counter", "worker", 2, { terms: { budget: 15 } as JsonObject }),
      move("accept", "main", 3)
    ];
    const n = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves });
    expect(n.status).toBe("agreed");
    expect(n.rounds).toBe(2);
    expect(n.agreedTerms).toEqual({ budget: 15 });
  });

  it("marks rejected and escalated outcomes", () => {
    const rejected = createOmegaMainWorkerNegotiation({
      main: MAIN,
      worker: WORKER,
      moves: [move("offer", "main", 1, { terms: { x: 1 } as JsonObject }), move("reject", "worker", 2)]
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.agreedTerms).toBeUndefined();

    const escalated = createOmegaMainWorkerNegotiation({
      main: MAIN,
      worker: WORKER,
      moves: [move("ask", "worker", 1, { message: "blocked" }), move("escalate", "worker", 2)]
    });
    expect(escalated.status).toBe("escalated");
  });

  it("stays open and surfaces trailing unanswered questions", () => {
    const moves = [
      move("offer", "main", 1, { terms: { x: 1 } as JsonObject }),
      move("clarify", "worker", 2, { message: "does this include tests?" }),
      move("ask", "worker", 3, { message: "what about the lint step?" })
    ];
    const n = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves });
    expect(n.status).toBe("open");
    expect(n.openQuestions).toEqual(["does this include tests?", "what about the lint step?"]);
  });

  it("flags foreign participants that are neither main nor worker", () => {
    const intruder = { id: "rogue" };
    const moves = [
      move("offer", "main", 1, { terms: { x: 1 } as JsonObject }),
      { ...move("counter", "worker", 2), from: intruder }
    ];
    const n = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves });
    expect(n.foreignParticipants).toEqual(["rogue"]);
    expect(n.moves.find((m) => m.id === "m-2")?.fromRole).toBe("other");
  });

  it("is deterministic and input-order independent (sorted by timestamp)", () => {
    const moves = [
      move("offer", "main", 1, { terms: { x: 1 } as JsonObject }),
      move("counter", "worker", 2, { terms: { x: 2 } as JsonObject }),
      move("accept", "main", 3)
    ];
    const a = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves });
    const b = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves: [...moves].reverse() });
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.negotiationId).toBe(a.negotiationId);
    expect(a.moves.map((m) => m.id)).toEqual(["m-1", "m-2", "m-3"]); // re-sorted ascending
  });

  it("round-trips guard/parse and summarizes", () => {
    const n = createOmegaMainWorkerNegotiation({
      main: MAIN,
      worker: WORKER,
      moves: [move("offer", "main", 1, { terms: { x: 1 } as JsonObject }), move("accept", "worker", 2)]
    });
    expect(isOmegaMainWorkerNegotiation(n)).toBe(true);
    expect(parseOmegaMainWorkerNegotiation(n)).toBe(n);
    expect(summarizeOmegaMainWorkerNegotiation(n)).toMatchObject({ status: "agreed", rounds: 1, hasAgreedTerms: true });
    expect(() => parseOmegaMainWorkerNegotiation({ protocol: "nope" })).toThrow();
  });

  it("turns an agreed negotiation into a worker->main commitment (and nothing otherwise)", () => {
    const agreed = createOmegaMainWorkerNegotiation({
      main: MAIN,
      worker: WORKER,
      taskId: "t-77",
      moves: [move("offer", "main", 1, { terms: { scope: "fix calc.py", maxCommands: 20 } as JsonObject }), move("accept", "worker", 2)]
    });
    const commitment = commitmentFromOmegaMainWorkerNegotiation(agreed);
    expect(commitment).toBeDefined();
    expect(commitment!.from.id).toBe("worker");
    expect(commitment!.to?.id).toBe("main");
    expect(commitment!.status).toBe("active");
    expect(commitment!.taskId).toBe("t-77");
    expect(commitment!.statement).toContain("fix calc.py");
    expect(commitment!.metadata?.negotiationId).toBe(agreed.negotiationId);

    // not agreed -> no commitment
    const open = createOmegaMainWorkerNegotiation({ main: MAIN, worker: WORKER, moves: [move("offer", "main", 1, { terms: { x: 1 } as JsonObject })] });
    expect(commitmentFromOmegaMainWorkerNegotiation(open)).toBeUndefined();
  });
});
