import { describe, expect, it } from "vitest";
import {
  asTyped,
  FOOTER,
  hostedBanner,
  nothingRan,
  run,
  sharedPublic,
  typedPath,
  useHelpGuard,
} from "./help-no-write.test-helper.js";

// Lead ruling 270 (Q2), the other half of help-no-write.test.ts's alias forms (every other one), so the two files run
// side by side. The setup, the guard and the checks are in help-no-write.test-helper.ts.

useHelpGuard();

describe.each([["a family's alias", sharedPublic.filter((_, index) => index % 2 === 1)]] as const)(
  "%s, with every subcommand: --help prints the canonical page, runs nothing and writes nothing",
  (_kind, list) => {
    it.each(list.map((form) => [`${form.alias} ${form.subcommand}`, form] as const))(
      "%s",
      async (_name, form) => {
        const bare = [form.alias, form.subcommand, "--help"];
        const plausible = [form.alias, form.subcommand, ...form.words, "--help"];
        const alias = await run(bare);
        const short = await run([form.alias, form.subcommand, "-h"]);
        const after = await run(plausible);
        const canonical = await run([form.family, form.subcommand, "--help"]);
        const canonicalAfter = await run([form.family, form.subcommand, ...form.words, "--help"]);
        for (const [result, label] of [
          [alias, "--help"],
          [short, "-h"],
          [after, "--help after the usage words"],
          [canonical, "canonical --help (control)"],
          [canonicalAfter, "canonical, after the usage words (control)"],
        ] as const) {
          nothingRan(result, label);
        }
        expect
          .soft(
            canonical.out.slice(hostedBanner(canonical.out).length).split("\n")[0],
            "canonical: the shared help page (control)",
          )
          .toBe(`omega ${form.family} ${form.subcommand}`);
        expect.soft(canonical.out, "canonical: the shared help page (control)").toContain(FOOTER);
        expect
          .soft(alias.out, "--help: printed the canonical family's page")
          .toBe(
            asTyped(canonical.out, [form.family, form.subcommand], [form.alias, form.subcommand]),
          );
        expect.soft(short.out, "-h: printed the same page as --help").toBe(alias.out);
        expect
          .soft(after.out, "--help after the usage words: printed the canonical family's page")
          .toBe(
            asTyped(
              canonicalAfter.out,
              typedPath([form.family, form.subcommand, ...form.words]),
              typedPath(plausible),
            ),
          );
      },
      120_000,
    );
  },
);
