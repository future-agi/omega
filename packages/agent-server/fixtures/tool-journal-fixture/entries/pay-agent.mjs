import { payAgentGraph, runtimeWith } from "./lib.mjs";
export const workflow = payAgentGraph("pay-agent");
export const runtime = runtimeWith();
