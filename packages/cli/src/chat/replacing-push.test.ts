import type { ToolApprovalRequest } from "@omega/core";
import { describe, expect, it } from "vitest";
import { replacesByPush, startsReplacingPush } from "./replacing-push.js";

const asks = (command: string): Promise<boolean> =>
  startsReplacingPush(
    { toolName: "shell", arguments: { command } } as unknown as ToolApprovalRequest,
    {},
    process.cwd(),
  );

describe("a push that replaces or deletes commits on the other side", () => {
  it.each([
    "git push --force origin main",
    "git push -f",
    "git push -uf origin main",
    "git push --force-with-lease",
    "git push --mirror",
    "git push --prune origin",
    "git push origin --delete old",
    "git push origin :old",
    "git push origin +main",
    "git -C sub -c a.b=c push -f",
    "/usr/bin/git push -f",
  ])("%s", async (line) => {
    expect(replacesByPush(line.split(" "))).toBe(true);
    expect(await asks(line)).toBe(true);
  });

  it.each([
    "git push",
    "git push -u origin main",
    "git push origin main:main",
    "git push --tags --follow-tags origin HEAD",
    "git push --porcelain --progress --no-verify",
    "git commit -m 'push --force'",
    "echo git push -f",
    "npm run push -- -f",
    "docker push me/shop:v1-f",
  ])("not %s", async (line) => {
    expect(await asks(line)).toBe(false);
  });
});
