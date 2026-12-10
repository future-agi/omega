// Type contract: a run request names no stream fields (they come from a stream's query), and a cron's run request does.
// A line marked `@ts-expect-error` must not compile; the file fails `tsc` when it does.
import type { StudioCronRunRequest, StudioEntryRunRequest } from "../src/index.js";

export const cron: StudioCronRunRequest = { input: "x", streamMode: ["values"], streamSubgraphs: true, streamResumable: false };
export const run: StudioEntryRunRequest = { input: "x", multitaskStrategy: "reject" };
export const cronIsARun: StudioEntryRunRequest = cron;

// @ts-expect-error a run request has no streamMode
export const withMode: StudioEntryRunRequest = { input: "x", streamMode: ["values"] };
// @ts-expect-error a run request has no streamSubgraphs
export const withSubgraphs: StudioEntryRunRequest = { input: "x", streamSubgraphs: true };
// @ts-expect-error a run request has no streamResumable
export const withResumable: StudioEntryRunRequest = { input: "x", streamResumable: true };
