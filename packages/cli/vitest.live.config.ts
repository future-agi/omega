import { configDefaults, defineConfig } from "vitest/config";
import keylessConfig from "./vitest.config.js";

// The keyless config's projects name its own file sets, so the live config keeps its settings but not its projects.
const { projects: _keylessProjects, ...keylessTest } = keylessConfig.test ?? {};

// This config is an explicit opt-in. Each live test still requires its own
// authorization flag and credentials; merely having credentials is not consent.
export default defineConfig({
  ...keylessConfig,
  test: {
    ...keylessTest,
    include: ["src/**/*.live.test.ts"],
    exclude: [...configDefaults.exclude],
  },
});
