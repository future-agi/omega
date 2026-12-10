#!/usr/bin/env node

import { hardenOmegaEntryPoint } from "@omega/core";
import { runTuiCorpusCommand } from "./tui-corpus-command.js";

// Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
hardenOmegaEntryPoint({ entry: "omega-tui-corpus" });

void runTuiCorpusCommand(process.argv.slice(2)).then((exitCode) => {
  process.exitCode = exitCode;
});
