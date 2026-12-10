// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: each line fails the typecheck
// when the package entry stops exporting RemoteRunCommand or its fields drift from LangGraph's Command.
import type { RemoteCommandUpdate, RemoteGoto, RemoteRunCommand, RemoteRunCommandRequest, RemoteRuns } from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const commandFields: Same<keyof RemoteRunCommand, "resume" | "update" | "goto"> = true;
export const requestFields: Same<keyof RemoteRunCommandRequest, "command" | "input"> = true;
export const commandOfRequest: Same<RemoteRunCommandRequest["command"], RemoteRunCommand> = true;
export const resume: RemoteRunCommand = { resume: { plan: "pro" } };
export const langGraphShape: RemoteRunCommand = { resume: "yes", update: { a: 1 }, goto: "node" };
export const pairsShape: RemoteRunCommand = { resume: "yes", update: [["a", 1], ["b", { c: null }]] };
export const pairsAlone: RemoteRunCommand = { update: [["a", 1]] };
// `update` and `goto` are declared `unknown`, as at the release before this server took them, so every call that compiled
// there still compiles. The client refuses a null or malformed value at run time with `invalid_request`.
export const baseUpdateShapes: RemoteRunCommand[] = [{ update: 1 }, { update: null }, { update: "x" }, { update: { a: new Date() } }, { update: undefined }];
export const baseGotoShapes: RemoteRunCommand[] = [{ goto: 1 }, { goto: null }, { goto: ["a", { node: "b", input: 1 }] }, { goto: undefined }];
export const resumeWithBaseShapes: RemoteRunCommand = { resume: "yes", update: null, goto: null };
export const updateForms: RemoteCommandUpdate[] = [{ a: 1 }, [["a", 1]]];
export const gotoForms: RemoteGoto[] = ["node", { node: "node", input: null }];
export const commandUpdateIsUnknown: Same<RemoteRunCommand["update"], unknown> = true;
export const commandGotoIsUnknown: Same<RemoteRunCommand["goto"], unknown> = true;
// @ts-expect-error a pair is [channel, value]: two items.
export const threeItemPair: RemoteCommandUpdate = [["a", 1, 2]];
export const resumeRequest: RemoteRunCommandRequest = { command: { resume: 1 }, input: null };
export type CreateTakesCommand = RemoteRunCommandRequest extends Parameters<RemoteRuns["create"]>[0] ? true : false;
export const createTakesCommand: CreateTakesCommand = true;
export type WaitTakesCommand = RemoteRunCommandRequest extends Parameters<RemoteRuns["wait"]>[0] ? true : false;
export const waitTakesCommand: WaitTakesCommand = true;
export type StreamTakesCommand = RemoteRunCommandRequest extends Parameters<RemoteRuns["stream"]>[0] ? true : false;
export const streamTakesCommand: StreamTakesCommand = true;
