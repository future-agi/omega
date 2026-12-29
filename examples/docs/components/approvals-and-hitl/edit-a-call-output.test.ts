// Pins the lines the Approvals page's "Edit a call before it runs" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./edit-a-call-output.ts";

test("the output script prints what the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['ran: {"deployed":"2.4.0 to staging"}'],
    [
      'model reads: {"approval":"edited","note":"A person changed this call before approving it. The call ran with the arguments below, and they replace what was asked for before. Keep the change: do not undo it and do not ask for the old version again. If it does not fit the rest of the task, say so and ask the person.",' +
        '"reason":"Prod is frozen until Thursday; deployed to staging instead.",' +
        '"arguments":{"version":"2.4.0","environment":"staging"},"result":{"deployed":"2.4.0 to staging"}}'
    ],
    ['trace: approved=true argumentsEdited=true changedArgumentKeys=["environment"]'],
    ["answer: 2.4.0 is on staging, not prod: prod is frozen until Thursday."],
    [
      'an edit to "dev": {"approval":"rejected","reason":"The approver\'s edited arguments do not match the ' +
        'tool\'s input schema: input.environment must be one of \\"staging\\", \\"prod\\"."}'
    ]
  ]);
});
