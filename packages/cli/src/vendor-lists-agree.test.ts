import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CONNECT_VENDORS } from "./connect/backend.js";
import { main } from "./index.js";

async function run(args: string[]): Promise<string> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  try {
    await main(args);
  } finally {
    spy.mockRestore();
  }
  return out;
}

describe("SURF-09: every surface names the same model vendors", () => {
  let home: string;
  const saved = process.env["HOME"];
  beforeAll(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-vendors-"));
    process.env["HOME"] = home;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env["HOME"];
    else process.env["HOME"] = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it("login help, the full reference and auth status each list every vendor, and show --key", async () => {
    const login = await run(["login", "--help"]);
    const full = await run(["help", "--all"]);
    const status = await run(["auth", "status"]);
    for (const vendor of CONNECT_VENDORS) {
      expect(login, `login --help lacks ${vendor}`).toMatch(new RegExp(`(^|[ ,])${vendor}(,|$| )`, "m"));
      expect(full, `help --all lacks ${vendor}`).toContain(vendor);
      expect(status, `auth status lacks ${vendor}`).toContain(`${vendor}:`);
    }
    expect(full).toContain("omega login <vendor> --api-key [--key <value>]");
    expect(login).toContain("--key <value>");
  });
});
