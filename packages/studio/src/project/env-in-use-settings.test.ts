/** A provider's setting is no secret, and every other value is one: for the project's own as for the one in use, which the shell sets. */
import { expect, it } from "vitest";
import { StudioEnvironment } from "./env.js";

const PASSWORD = ["made", "up", "7f3c91"].join("-");
const DATABASE = "postgres://shell.test/one";

it.each(["apply", "stage"] as const)(
  "shows a known setting that the shell sets, and hides the rest of what is in use (%s)",
  (way) => {
    const environment = new StudioEnvironment({
      LANGSMITH_TRACING: "true",
      OPENAI_BASE_URL: `https://ann:${PASSWORD}@models.test/v1`,
      DATABASE_URL: DATABASE,
    });
    // This process never takes an address from a project, so only the project's own process is given one.
    const address = way === "stage" ? { OPENAI_BASE_URL: "https://project.test/v1" } : {};
    environment[way](
      {
        LANGSMITH_TRACING: "false",
        ...address,
        DATABASE_URL: "postgres://project.test/two",
      },
      "The project env",
    );
    const secrets = environment.secretValues();
    expect(secrets).toEqual(expect.arrayContaining([DATABASE, "postgres://project.test/two"]));
    expect(secrets.includes(PASSWORD)).toBe(way === "stage");
    for (const shown of ["true", "false", "https://models.test/v1", "models.test", "project.test"])
      expect(secrets).not.toContain(shown);
  },
);
