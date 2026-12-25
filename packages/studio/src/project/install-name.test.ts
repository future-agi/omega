import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { installName } from "./install-name.js";
import { importLoadError } from "./module-errors.js";

const { names, ship } = JSON.parse(
  readFileSync(new URL("../../../../release/distribution.json", import.meta.url), "utf8"),
) as { names: { npm: string }; ship: { cli: string; libraries: string[] } };

/** What omega dev and omega serve say of an entry that imports a package its project does not have. */
const hintFor = (pkg: string) =>
  importLoadError(
    Object.assign(new Error(`Cannot find package '${pkg}' imported from /p/main.ts`), {
      code: "ERR_MODULE_NOT_FOUND",
    }),
    { id: "copied", module: "./main.ts", root: "/p" },
  ).hint ?? "";

describe("an entry that imports a package its project does not have", () => {
  it.each(ship.libraries)("%s is installed by its published name", (pkg) => {
    const npm = `"${pkg}@npm:${pkg.replace("@omega/", `${names.npm}-`)}@^1"`;
    expect(installName(pkg)).toBe(npm);
    expect(hintFor(pkg)).toContain(`\`pnpm add ${npm}\` or \`npm install ${npm}\``);
    expect(hintFor(pkg).replaceAll(npm, "")).not.toMatch(/(add|install) @omega/);
  });

  it("the core can also be linked in a checkout", () => {
    expect(hintFor("@omega/core")).toBe(
      'Install it (for example `pnpm add "@omega/core@npm:@future-agi/omega-core@^1"` or `npm install "@omega/core@npm:@future-agi/omega-core@^1"`), ' +
        "or in an Omega source checkout scaffold with `omega init` (or link `@omega/core` to the checkout's `packages/core`), then restart omega dev.",
    );
  });

  it.each([ship.cli, "@omega/managed-client", "@omega/no-such-package"])(
    "%s, which npm does not have from Omega, gets no install line",
    (pkg) => {
      expect(installName(pkg)).toBeUndefined();
      expect(hintFor(pkg)).toBe(
        `Omega does not publish ${pkg}, and a package that npm has under this name is not Omega's. Correct the import, then restart omega dev.`,
      );
    },
  );

  it("an installed omega, which refuses the name, says which one to import", () => {
    const refusal = Object.assign(new Error('omega refused to load "@omega/core": ...'), {
      code: "ERR_OMEGA_HELD_NAME",
    });
    const { hint } = importLoadError(refusal, { id: "copied", module: "./main.ts", root: "/p" });
    expect(hint).toBe(
      "An import names a package under the @omega npm scope, which belongs to an unrelated third party. Import Omega's published package instead, such as @future-agi/omega-core, and save the file.",
    );
  });

  it("any other package keeps its own name", () => {
    expect(hintFor("zod")).toBe(
      "Install it (for example `pnpm add zod` or `npm install zod`), then restart omega dev.",
    );
  });
});
