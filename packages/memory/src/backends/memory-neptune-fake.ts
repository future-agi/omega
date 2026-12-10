import { NEPTUNE_STATEMENTS, type NeptuneTransport } from "./memory-neptune.js";

/**
 * AN IN-PROCESS EMULATOR OF THE NEPTUNE openCypher ENDPOINT — the bed the conformance kit runs the
 * Neptune Database driver against, because Neptune is SaaS-only: it is a managed cluster inside a
 * VPC, there is no daemon to `docker run`, so the sibling drivers' "kit against a real server"
 * evidence class does not exist here at $0.
 *
 * ## This is NOT a Cypher engine, on purpose
 *
 * Emulating openCypher would be a project, and a half-emulated query language is a fake that
 * flatters. Instead this file implements EXACTLY the eight constant statements in
 * `NEPTUNE_STATEMENTS` and throws on anything else. That makes the fake's claim precise and
 * checkable: it says "the driver sends these eight statements and nothing else", and the driver
 * cannot drift away from them without going red here. The statements are imported from the driver
 * rather than retyped, so the two cannot fall out of sync.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * It proves DRIVER LOGIC: that the driver, given a transport honouring the documented
 * request/response shapes, is byte-identical to the reference law, fails its falsifiers, and holds
 * tenancy. It does NOT prove the shapes — the `{"results": [...]}` envelope, the form-urlencoded
 * request with `parameters` as a JSON string, and the openCypher semantics of `MERGE`/`coalesce`
 * are transcribed from the published documentation
 * (https://docs.aws.amazon.com/neptune/latest/userguide/access-graph-opencypher-queries.html) and
 * stay ASSUMED until `memory-neptune.live.test.ts` buys them against a real cluster.
 *
 * ## The one documented behaviour this emulator CANNOT reproduce, stated
 *
 * The real endpoint returns HTTP 200 and then appends an error into the chunked body when a query
 * fails mid-stream. That is a transport-level property of the live service; here the transport is
 * replaced, so the driver's guard against it (a 200 with no `results` array is a failure) is
 * unexercised by the kit and is bought only by the live smoke.
 *
 * ## Deliberate fidelities
 *
 *  - `MATCH` returns rows in the graph's own order — here, id order — NEVER insertion order, so a
 *    driver that trusts result order instead of its `seq` property goes visibly red.
 *  - `MERGE ... SET n.seq = coalesce(n.seq, $seq)` keeps an existing node's `seq`, which is what
 *    makes replacement non-reordering; a driver that overwrote it would move the record.
 *  - The `partition` and `embedderId` properties are matched exactly, so a leak across either
 *    boundary shows up as a wrong row rather than as a silent pass.
 */

interface RecordNode {
  readonly partition: string;
  readonly id: string;
  seq: number;
  scope: string;
  record: string;
}

interface VectorNode {
  readonly partition: string;
  readonly embedderId: string;
  readonly id: string;
  exact: string;
}

export interface FakeNeptuneTransport extends NeptuneTransport {
  /** Every statement, recorded for wiring assertions. */
  readonly calls: { query: string; parameters?: Record<string, unknown> }[];
  /** The LIVE node maps — the door the stored-vector falsifier perturbs through, out of band. */
  readonly records: Map<string, RecordNode>;
  readonly vectors: Map<string, VectorNode>;
}

/** Composite map keys, EXPORTED so a test never hand-concatenates one — and built with
 * `JSON.stringify`, which is injective and printable. An invisible control character as a
 * separator is the `memory-elastic.ts` NUL-byte class of defect; this file was drafted with one
 * and the repository would not have caught it in a Map key, so it is spelled out instead. */
export const fakeNeptuneRecordKey = (partition: string, id: string): string => JSON.stringify(ownJsonCopy([partition, id]));
export const fakeNeptuneVectorKey = (partition: string, embedderId: string, id: string): string =>
  JSON.stringify(ownJsonCopy([partition, embedderId, id]));

function requireString(parameters: Record<string, unknown>, name: string): string {
  const value = parameters[name];
  if (typeof value !== "string") {
    throw new Error(`fake-neptune 400: parameter $${name} must be a string`);
  }
  return value;
}

/** Build a fresh, EMPTY emulated graph. Each conformance `create` gets its own — a fake that reuses
 * yesterday's nodes would be measuring yesterday's corpus. */
export function createFakeNeptuneTransport(): FakeNeptuneTransport {
  const records = new Map<string, RecordNode>();
  const vectors = new Map<string, VectorNode>();
  const calls: { query: string; parameters?: Record<string, unknown> }[] = [];

  return {
    calls,
    records,
    vectors,
    async openCypher(query: string, parameters?: Record<string, unknown>): Promise<{ results: unknown[] }> {
      calls.push({ query, ...(parameters !== undefined ? { parameters } : {}) });
      const args = parameters ?? {};

      if (query === NEPTUNE_STATEMENTS.ping) {
        return { results: [{ ok: 1 }] };
      }

      if (query === NEPTUNE_STATEMENTS.upsertRecord) {
        const partition = requireString(args, "partition");
        const id = requireString(args, "id");
        const key = fakeNeptuneRecordKey(partition, id);
        const existing = records.get(key);
        // `coalesce(n.seq, $seq)`: an existing node keeps its seq, so replacement cannot reorder.
        const seq = existing?.seq ?? Number(args.seq);
        records.set(key, { partition, id, seq, scope: requireString(args, "scope"), record: requireString(args, "record") });
        return { results: [{ seq }] };
      }

      if (query === NEPTUNE_STATEMENTS.loadRecords) {
        const partition = requireString(args, "partition");
        // The graph's own order, not insertion order — a driver that trusts it goes red.
        return {
          results: [...records.values()]
            .filter((node) => node.partition === partition)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((node) => ({ id: node.id, seq: node.seq, record: node.record }))
        };
      }

      if (query === NEPTUNE_STATEMENTS.deleteRecord) {
        records.delete(fakeNeptuneRecordKey(requireString(args, "partition"), requireString(args, "id")));
        return { results: [] };
      }

      if (query === NEPTUNE_STATEMENTS.upsertVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        const rows = args.rows;
        if (!Array.isArray(rows)) {
          throw new Error("fake-neptune 400: parameter $rows must be a list for UNWIND");
        }
        for (const row of rows as { id?: unknown; exact?: unknown }[]) {
          if (typeof row.id !== "string" || typeof row.exact !== "string") {
            throw new Error("fake-neptune 400: each UNWIND row needs a string id and a string exact");
          }
          vectors.set(fakeNeptuneVectorKey(partition, embedderId, row.id), { partition, embedderId, id: row.id, exact: row.exact });
        }
        return { results: [] };
      }

      if (query === NEPTUNE_STATEMENTS.knownVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        return {
          results: [...vectors.values()]
            .filter((node) => node.partition === partition && node.embedderId === embedderId)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((node) => ({ id: node.id }))
        };
      }

      if (query === NEPTUNE_STATEMENTS.fetchVectors) {
        const partition = requireString(args, "partition");
        const embedderId = requireString(args, "embedderId");
        const ids = args.ids;
        if (!Array.isArray(ids)) {
          throw new Error("fake-neptune 400: parameter $ids must be a list for `IN`");
        }
        const wanted = new Set(ids.map((id) => String(id)));
        return {
          results: [...vectors.values()]
            .filter((node) => node.partition === partition && node.embedderId === embedderId && wanted.has(node.id))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((node) => ({ id: node.id, exact: node.exact }))
        };
      }

      if (query === NEPTUNE_STATEMENTS.deleteVector) {
        vectors.delete(fakeNeptuneVectorKey(requireString(args, "partition"), requireString(args, "embedderId"), requireString(args, "id")));
        return { results: [] };
      }

      // The whole point of the constant-statement design: an unrecognised query is a driver that
      // drifted, and it fails here rather than being half-interpreted by a toy Cypher engine.
      throw new Error(`fake-neptune 400: this emulator implements only the statements in NEPTUNE_STATEMENTS; received: ${query}`);
    }
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownJsonCopy } from "../internal/own-fields.js";
