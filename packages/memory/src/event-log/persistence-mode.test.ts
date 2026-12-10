import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./event-log.js";

describe("memory event log file mode", () => {
  it("is created 0600 and a loosened file is tightened on the next append", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-evlog-"));
    const filePath = join(dir, "events.jsonl");
    writeFileSync(filePath, "");
    chmodSync(filePath, 0o644);
    const log = createMemoryEventLog({ filePath });
    log.append({
      kind: "claim",
      scope: createMemoryScopeRef({ id: "a", scope: "agent", orgId: "acme", agentId: "a" }),
      producer: { id: "w", source: "learning" },
      content: { text: "x" }
    });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });
});
