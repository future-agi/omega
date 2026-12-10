import { payTwiceGraph, runtimeWith } from "./lib.mjs";
export const workflow = payTwiceGraph("pay-twice");
export const runtime = runtimeWith();
