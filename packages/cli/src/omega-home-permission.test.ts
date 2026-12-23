import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { omegaHomePermissionLine } from "./omega-home-permission.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-home-permission-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const refused = (file: string, code = "EACCES"): Error =>
  Object.assign(new Error(`${code}: permission denied, lstat '${file}'`), { code, path: file });

describe.skipIf(process.getuid === undefined)("a refused read in Omega's own folder", () => {
  const uid = process.getuid?.() || 1000;
  const home = path.join(scratch, "omega-home");
  mkdirSync(home);
  const file = path.join(home, "connect.json");
  writeFileSync(file, "{}");
  chmodSync(file, 0o600);
  const env = { OMEGA_HOME: home };

  it("another user's folder: says so and gives the command that takes it back", () => {
    const line = omegaHomePermissionLine(refused(file), env, uid + 1);
    expect(line).toContain("belongs to another user");
    expect(line).toContain('sudo chown -R "$(id -u)" "$OMEGA_HOME"');
    expect(line).not.toContain("EACCES");
    expect(omegaHomePermissionLine(refused(path.join(home, "none", "x")), env, uid + 1)).toContain(
      "belongs to another user",
    );
  });

  it("the default folder is shown as ~/.omega", () => {
    expect(
      omegaHomePermissionLine(
        refused(path.join(process.env.HOME ?? "", ".omega", "connect.json")),
        {},
        uid,
      ),
    ).toContain("~/.omega");
  });

  it("the person's own folder without permission: gives chmod", () => {
    const owner = process.getuid?.() ?? 0;
    if (owner === 0) return;
    expect(omegaHomePermissionLine(refused(file), env, owner)).toContain(
      'chmod -R u+rwX "$OMEGA_HOME"',
    );
  });

  it("keeps every other error as it is", () => {
    expect(omegaHomePermissionLine(refused("/etc/shadow"), env, uid)).toBeUndefined();
    expect(omegaHomePermissionLine(refused(`${home}-other/x`), env, uid)).toBeUndefined();
    expect(omegaHomePermissionLine(refused(file, "ENOENT"), env, uid)).toBeUndefined();
    expect(omegaHomePermissionLine(new Error("EACCES"), env, uid)).toBeUndefined();
    expect(omegaHomePermissionLine(refused(file), env, 0)).toBeUndefined();
  });
});
