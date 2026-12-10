// Society formation, live: the page's example, form.ts, unchanged, with a real model scoring every
// candidate for every role. It checks what the page promises: one bid per role and candidate, the
// best bid fills each role, and the plan is formed.
//
// `vertex:` and `ollama:` are not model-string prefixes, so the test passes the real provider
// through main's runAgent options, as the page tells readers to do.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/gaps/gap-talk/society/form.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { main } from "./form.ts";

const live = liveModel();

test("a real model's bids fill each role with the candidate that fits it", { skip: live.skip }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { byModel } = await main(live.id!, { providers: [live.provider!] });
  const printed = log.mock.calls.map((call) => String(call.arguments[0]));
  log.mock.restore();

  liveLog(`model: ${live.label}`);
  for (const line of printed) liveLog(line);

  assert.equal(byModel.bidsRequested, 6, "one bid per role and candidate");
  assert.equal(byModel.bidsReturned, 6, "every reply parsed as a bid");
  assert.equal(byModel.plan.status, "formed");
  const winner = (role: string) => byModel.plan.assignments.find((a) => a.roleName === role)?.candidateId;
  assert.equal(winner("investigator"), "ana", "the stack-trace reader fits the investigation");
  assert.equal(winner("fixer"), "raj", "the SQL writer fits the database change");
});
