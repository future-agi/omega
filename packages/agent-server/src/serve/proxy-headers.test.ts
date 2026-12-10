// The private x-omega-* headers belong to the front: a client that sends one has it dropped before the request reaches Studio,
// so a forged x-omega-command-runs cannot widen or narrow the runs the front authorized.
import { describe, expect, it } from "vitest";
import { requestHeaders } from "./proxy.js";

describe("headers the front forwards", () => {
  it("drops every private x-omega header a client sends, including x-omega-command-runs, in any letter case", () => {
    const sent = {
      "x-omega-command-runs": '["forged"]', "X-Omega-Command-Runs": '["forged"]', "x-omega-actor": "{}", "x-omega-thread-stamp": "{}",
      "x-omega-thread-scope": "{}", "x-omega-thread-create": "1", "x-omega-expire-before": "1", "x-omega-serve-scoped-key": "k", "x-omega-dispatch-scope": "s",
      accept: "application/json", "x-custom": "kept"
    };
    expect(requestHeaders(sent)).toEqual({ accept: "application/json", "x-custom": "kept" });
  });
});
