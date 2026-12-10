import { chargeOnlyGraph, runtimeWith } from "./lib.mjs";
// The project turns the journal off: a deployment still refuses to run its tool node.
export const workflow = chargeOnlyGraph("charge-no-journal");
export const runtime = runtimeWith({ journal: false });
