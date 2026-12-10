// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: each line fails the typecheck
// when the plain preset bodies drift from what the server takes (a caller id with ifExists; a version that
// renames, clears the description, moves or sets context without a config).
import type { RemoteAssistantCreate, RemoteAssistants, RemoteAssistantVersionCreate } from "../src/index.js";

export const createWithId: RemoteAssistantCreate = { id: "pro", ifExists: "do_nothing", name: "Pro", config: {} };
export const createRaise: RemoteAssistantCreate = { id: "pro", ifExists: "raise", name: "Pro", config: {}, note: "n", default: true };
export const rename: RemoteAssistantVersionCreate = { name: "Renamed" };
export const clearDescription: RemoteAssistantVersionCreate = { description: null };
export const move: RemoteAssistantVersionCreate = { entryId: "desk", note: "moved" };
export const context: RemoteAssistantVersionCreate = { context: { tier: "pro" }, metadata: { team: "a" } };
export const whole: RemoteAssistantVersionCreate = { config: { instructions: "x" }, name: "Renamed", description: "d" };
// @ts-expect-error ifExists is raise or do_nothing
export const badIfExists: RemoteAssistantCreate = { id: "pro", ifExists: "replace", name: "Pro", config: {} };
export type VersionTakesPlain = RemoteAssistantVersionCreate extends Parameters<RemoteAssistants["createVersion"]>[1] ? true : false;
export const versionTakesPlain: VersionTakesPlain = true;
