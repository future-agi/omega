import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { StudioAuditFile } from "./audit-file.js";

/** Made up, and of no shape that a masker knows, so only a reason that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");

describe("an audit record that is not valid JSON", () => {
  it("is unreadable, and the reason quotes nothing of it", async () => {
    const audit = await StudioAuditFile.open(":memory:");
    try {
      audit.insert({
        entryId: "e1",
        recordedAt: "2026-01-01T00:00:00.000Z",
        authorizationJson: "{}",
      });
      const broken = `{"note": ${VALUE}}`;
      audit["db"].prepare("UPDATE omega_audit_log SET authorization_json = ?").run(broken);
      const [row] = audit.rows();
      expect(row).toMatchObject({ entryId: "e1", unreadable: expect.stringMatching(/^JSON /u) });
      for (let at = 0; at + 4 <= VALUE.length; at += 1)
        expect(JSON.stringify(row)).not.toContain(VALUE.slice(at, at + 4));
    } finally {
      audit.close();
    }
  });
});

it("a stop record that is not valid JSON is named, and nothing of its text is repeated", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-stop-not-json-"));
  try {
    const store = join(root, "studio.sqlite");
    const file = `${store}.deployment-stop.json`;
    writeFileSync(file, `{"note": ${VALUE}}`);
    const message = "studio.sqlite.deployment-stop.json cannot be read: JSON Unexpected character";
    expect(() => StudioDeploymentStop.open(store, {} as never)).toThrow(new SyntaxError(message));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
