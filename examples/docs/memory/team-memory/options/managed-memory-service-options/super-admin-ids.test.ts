// With no superAdminIds every admin operation is refused; a non-admin sees only the nodes it may
// read; a super-admin removes content without a delete grant, and a principal without one cannot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./super-admin-ids.ts";

test("superAdminIds gates admin operations and widens listTree", async () => {
  assert.deepEqual(await main(), [
    "addNode with no super-admins: MMS_NOT_ADMIN",
    "inspectNode by sam: MMS_NOT_ADMIN",
    "deleteNode by sam: MMS_ACCESS_DENIED",
    "deleteNode by admin@acme: allowed",
    "listTree as sam: org:acme/team:ops",
    "listTree as admin@acme: 2 nodes"
  ]);
});
