// The project change stream's records, pure: over generated run and wait sequences (seeded; the seed and step are in
// every failure), a client that applies the server's snapshot and then each change holds exactly what the server
// reads, every step made here or elsewhere; a reconnect's snapshot replaces whatever it held; every frame fits its
// schema; and every status a view reads from the client's copy is the rule's word over the server's records.
import { describe, expect, it } from "vitest";
import {
  applyStudioChangeFrame, diffStudioProjectState, EMPTY_STUDIO_PROJECT_STATE, parseStudioChangeFrame, STUDIO_CHANGE_DELTA, studioChangeSnapshot,
  type StudioChangeDelta, type StudioProjectState
} from "./changes.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { studioShownRunStatus, studioShownThread, studioThreadRunStates } from "./shown-status.js";
import { simulatedInterrupt, simulatedProjectState } from "./testing/project-states.js";
import { simulatedToolWaits, studioThreadSequence } from "./testing/thread-sequences.js";

const SEEDS = Array.from({ length: 300 }, (_, index) => index + 1);
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const fits = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);

describe("the project change stream", () => {
  it(`over ${SEEDS.length} generated sequences the client's copy is the server's after every change, here or elsewhere`, () => {
    let changes = 0;
    let elsewhere = 0;
    for (const seed of SEEDS) {
      const steps = studioThreadSequence(seed, { steps: 30 });
      let server = simulatedProjectState(steps[0]!, 0);
      const first = studioChangeSnapshot(server, "epoch_1", 0);
      expect(fits("StudioChangeSnapshot", first), `seed ${seed}: the snapshot fits its schema`).toEqual([]);
      let client = applyStudioChangeFrame(EMPTY_STUDIO_PROJECT_STATE, first);
      for (const [index, snapshot] of steps.entries()) {
        if (index === 0) continue;
        const where = `seed ${seed}, after "${snapshot.step}"`;
        const next = simulatedProjectState(snapshot, index);
        const settled = (id: string) => {
          const before = server.interrupts[id];
          return before === undefined ? undefined : simulatedInterrupt(before, "withdrawn");
        };
        const body = diffStudioProjectState(server, next, settled);
        server = next;
        if (body !== undefined) {
          const frame: StudioChangeDelta = { kind: STUDIO_CHANGE_DELTA, epoch: "epoch_1", seq: index, ...body };
          expect(fits("StudioChangeDelta", frame), `${where}: the change fits its schema`).toEqual([]);
          const sent = parseStudioChangeFrame({ event: frame.kind, data: JSON.stringify(frame) });
          expect(sent, `${where}: the frame reads back`).toEqual(frame);
          client = applyStudioChangeFrame(client, sent!);
          changes += 1;
          if (snapshot.by === "elsewhere") elsewhere += 1;
        }
        expect(client, `${where}: the client holds what the server reads`).toEqual(server);
        checkViews(client, snapshot.threads.flatMap((thread) => thread.runs), simulatedToolWaits(snapshot), where);
        // A reconnect now: the snapshot replaces whatever the client held (here its interrupts and one it missed the end of).
        if (index % 7 === 0) {
          const ghost = simulatedInterrupt({ id: "interrupt_ghost", runId: "run_ghost", kind: "tool" }, "pending");
          const stale: StudioProjectState = { ...EMPTY_STUDIO_PROJECT_STATE, interrupts: { ...client.interrupts, [ghost.id]: ghost } };
          client = applyStudioChangeFrame(stale, studioChangeSnapshot(server, "epoch_2", index));
        }
        expect(client, `${where}: after a reconnect too`).toEqual(server);
      }
    }
    expect(changes).toBeGreaterThan(5_000);
    expect(elsewhere).toBeGreaterThan(2_000);
  }, 60_000); // About 2 s on an idle machine; generous for a loaded one.

  it("a change with nothing in it is no change; an interrupt with no record left is removed by id", () => {
    const state = simulatedProjectState(studioThreadSequence(3)[6]!, 6);
    expect(diffStudioProjectState(state, state)).toBeUndefined();
    const pending = simulatedInterrupt({ id: "interrupt_9", runId: "run_1", kind: "tool" }, "pending");
    const before: StudioProjectState = { ...state, interrupts: { ...state.interrupts, [pending.id]: pending } };
    expect(diffStudioProjectState(before, state)).toMatchObject({ interrupts: [], removedInterruptIds: ["interrupt_9"] });
    expect(diffStudioProjectState(before, state, () => simulatedInterrupt(pending, "resolved"))?.interrupts.map((item) => item.status)).toEqual(["resolved"]);
    expect(parseStudioChangeFrame({ event: "studio.replayed", data: "{}" })).toBeUndefined();
    expect(parseStudioChangeFrame({ event: "studio.changes", data: "{\"kind\":\"studio.changes\",\"epoch\":\"e\",\"seq\":1}" })).toBeUndefined();
    expect(parseStudioChangeFrame({ event: "studio.changes", data: "not json" })).toBeUndefined();
  });
});

/** What each view reads from the client's copy: a run's word and a thread's mark, by the rule over the server's records. */
function checkViews(
  client: StudioProjectState, truth: ReadonlyArray<{ readonly id: string; readonly status: string }>, waits: ReadonlySet<string>, where: string
): void {
  for (const run of truth) {
    const held = client.runs[run.id]!;
    expect(studioShownRunStatus(held.status, held.toolCallWaiting), `${where}: run ${run.id}`)
      .toBe(studioShownRunStatus(run.status as typeof held.status, waits.has(run.id)));
    const asking = Object.values(client.interrupts).some((item) => item.runId === run.id && item.kind === "tool");
    expect(asking, `${where}: run ${run.id}'s waiting tool call is among the pending interrupts`).toBe(held.toolCallWaiting);
  }
  for (const thread of Object.values(client.threads)) {
    const states = studioThreadRunStates(thread.runs.map((run) => client.runs[run.id]!), waits);
    expect(thread.status, `${where}: thread ${thread.id}'s mark`).toBe(studioShownThread(states).status);
  }
}
