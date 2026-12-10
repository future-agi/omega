import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { chargeOnlyGraph, runtimeWith } from "./lib.mjs";
// The project sets its own journal: serve keeps it.
export const workflow = chargeOnlyGraph("charge-explicit");
export const runtime = runtimeWith({ journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "project-own" } });
