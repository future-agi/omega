import { describe, expect, it } from "vitest";
import { asgiStartReason } from "./asgi-start-reason.js";

const HINT = `. To see its error, run this in the project's folder with the Python it uses: python -m uvicorn web.app:app`;
const reason = (last: string) =>
  asgiStartReason(new Error(`ASGI application did not become ready: ${last}`), "web.app:app");

describe("why a project's Python app did not start", () => {
  it.each([
    [
      "uvicorn is not installed; add uvicorn to your project's requirements",
      "uvicorn is not installed; add uvicorn to your project's requirements",
    ],
    [
      "spawn python3 ENOENT",
      "Python was not found; install Python 3, or make a .venv in the project",
    ],
    [
      "ModuleNotFoundError: No module named 'google.cloud'",
      `Python has no module google.cloud; add it to your project's requirements${HINT}`,
    ],
    [
      'uvicorn.importer.ImportFromStringError: Attribute "app" not found in module "web.app".',
      `web.app:app was not found${HINT}`,
    ],
    ["KeyError: 'STRIPE_KEY'", `web.app:app raised KeyError while it started${HINT}`],
    [
      "ERROR: Application startup failed. Exiting.",
      `the startup code of web.app:app failed${HINT}`,
    ],
    ["", `web.app:app did not answer in time, or ended${HINT}`],
  ])("%s", (last, said) => {
    expect(reason(last)).toBe(said);
  });

  it("names an installation that lacks its own starter", () => {
    const message = "This installation of Omega lacks _asgi_launch.py; install Omega again";
    expect(asgiStartReason(new Error(message), "web.app:app")).toBe(message);
  });

  it("never repeats the app's own text", () => {
    for (const last of [
      "RuntimeError: /home/me/project secret-token",
      "sqlalchemy.exc.OperationalError: postgres://me:secret-token@db",
      "secret-token",
      "ModuleNotFoundError: No module named 'x'; secret-token",
      "This installation of Omega lacks secret-token",
    ]) {
      expect(reason(last)).not.toContain("secret-token");
      expect(asgiStartReason(new Error(last), "web.app:app")).not.toContain("secret-token");
    }
  });
});
