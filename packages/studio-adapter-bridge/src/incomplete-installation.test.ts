import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { incompleteInstallation } from "./postgres-host.js";

it("names a file of the package that is not there, and nothing else", () => {
  expect(incompleteInstallation(fileURLToPath(import.meta.url))).toBeUndefined();
  expect(incompleteInstallation("/home/me/omega/omega_bridge/gone.py")?.message).toBe(
    "This installation of Omega lacks gone.py; install Omega again",
  );
});
