import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";

// The package's own config plus the pollution sweep's setup file (scripts/pollution-sweep.mjs). The setup file does
// nothing unless OMEGA_POLLUTION_MODE is set; the normal suite never loads this config.
export default mergeConfig(base, defineConfig({
  test: { setupFiles: ["../../scripts/lib/pollution-setup.mjs"] }
}));
