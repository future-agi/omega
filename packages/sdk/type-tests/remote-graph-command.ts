// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: each line fails the typecheck
// when remoteGraph's invoke or stream stops taking LangGraph's Command, or batch starts taking one.
import type { JsonValue } from "@omega/core";
import type { RemoteGraph, RemoteGraphCommand } from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const invokeTakesCommand: Same<Parameters<RemoteGraph["invoke"]>[0], JsonValue | RemoteGraphCommand> = true;
export const streamTakesCommand: Same<Parameters<RemoteGraph["stream"]>[0], JsonValue | RemoteGraphCommand> = true;
export const batchTakesInputs: Same<Parameters<RemoteGraph["batch"]>[0], JsonValue[]> = true;
export const commandFields: Same<keyof RemoteGraphCommand, "resume" | "update" | "goto" | "graph"> = true;
// The shape of LangGraph JS's Command class: own fields, resume of its Resume parameter (unknown by default), goto
// defaulting to [], graph naming Command.PARENT.
declare class LangGraphCommand<Resume = unknown> {
  readonly lg_name: "Command";
  lc_direct_tool_output: boolean;
  graph?: string;
  update?: Record<string, unknown> | [string, unknown][];
  resume?: Resume;
  goto: string | string[];
}
interface Answer { readonly approved: boolean }
declare const graph: RemoteGraph;
declare const command: LangGraphCommand;
declare const typed: LangGraphCommand<Answer>;
declare const answer: Answer;
export const invoked: Promise<unknown> = graph.invoke(command, { configurable: { thread_id: "t1" } });
export const invokedTyped: Promise<unknown> = graph.invoke(typed);
export const invokedAnswer: Promise<unknown> = graph.invoke({ resume: answer });
export const streamed: AsyncIterable<unknown> = graph.stream(command, { configurable: { thread_id: "t1" } });
