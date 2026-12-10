import { configDefaults, defineConfig } from "vitest/config";
import keylessConfig from "./vitest.config.js";

// This config is an explicit opt-in. Each live test still requires its own
// authorization flag and credentials; merely having credentials is not consent.
export default defineConfig({
  ...keylessConfig,
  test: {
    ...keylessConfig.test,
    include: ["src/**/*.live.test.ts"],
    exclude: [...configDefaults.exclude],
  },
});
