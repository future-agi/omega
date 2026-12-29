/** One life of a server that hands work to helpers, for delegate-society-restart-process.test.ts. What it knows stands in files: the next life reads them. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createDelegateSocietyTool,
  type DelegateSocietyAdmission,
  type DelegateSocietyEarlierRecord,
  type JsonObject,
  type ToolExecutionContext,
} from "./index.js";

const [, , folder = "", life = "", answersWith = ""] = process.argv;
const file = path.join(folder, "records.jsonl");
const addTo = (where: string, line: string): void =>
  writeFileSync(where, `${existsSync(where) ? readFileSync(where, "utf8") : ""}${line}`);
interface Line {
  readonly id: string;
  readonly record?: DelegateSocietyEarlierRecord;
  readonly outcome?: DelegateSocietyEarlierRecord["outcome"];
  readonly evidenceSummary?: string;
}
const save = (line: Line): void => addTo(file, `${JSON.stringify(line)}\n`);
/** The records as the file has them, each with its end. */
function records(): DelegateSocietyEarlierRecord[] {
  const lines = existsSync(file)
    ? readFileSync(file, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Line)
    : [];
  const all = new Map<string, DelegateSocietyEarlierRecord>();
  for (const { id, record, ...end } of lines)
    all.set(id, record ?? ({ ...all.get(id)!, ...end } as DelegateSocietyEarlierRecord));
  return [...all.values()];
}
const left = records();
const effect = (what: string): void => addTo(path.join(folder, "effects.txt"), `${life} ${what}\n`);

const tool = createDelegateSocietyTool({
  workerProvider: {
    id: "nobody",
    supports: ["text"],
    billing: "free",
    generate: async () => ({ content: "x" }),
  },
  maxConcurrentSubtasks: 2,
  memberWorkspaceIsolation: "read-only-lanes",
  fanOutAdmission: true,
  fanOutAdmissionGate: async (): Promise<boolean | DelegateSocietyAdmission> =>
    answersWith === "records" ? { admitted: true, earlier: left } : true,
  beforeNode: ({ nodeId, parentId, goal }) =>
    save({
      id: nodeId,
      record: { kind: "node", nodeId, goal, ...(parentId === undefined ? {} : { parentId }) },
    }),
  afterNode: ({ nodeId, outcome, evidenceSummary }) =>
    save({ id: nodeId, outcome, evidenceSummary }),
  beforeMemberTask: ({ nodeId, taskId, subtaskId, objective }) =>
    save({ id: taskId, record: { kind: "member", nodeId, taskId, subtaskId, objective } }),
  afterMemberTask: ({ taskId, outcome, evidenceSummary }) =>
    save({ id: taskId, outcome, evidenceSummary }),
  workerExecutor: async ({ subtaskId }) => {
    effect(`begins ${subtaskId}`);
    // In its first life the second helper never comes to an end.
    if (life === "first" && subtaskId === "b")
      await new Promise((resolve) => setTimeout(resolve, 120_000));
    effect(`ends ${subtaskId}`);
    return `answer of ${subtaskId}`;
  },
});
const child = (id: string) => ({
  id,
  goal: `Read the file ${id}.txt and report it.`,
  role: "explore",
  independent: true,
  scope: [`${id}.txt`],
  successCriterion: `exactly "answer of ${id}"`,
});
const call = { task: "Read two files.", children: [child("a"), child("b")], callId: "call-1" };
const result = await tool.execute(call as unknown as JsonObject, {} as ToolExecutionContext);
process.stdout.write(JSON.stringify({ result, records: records() }));
