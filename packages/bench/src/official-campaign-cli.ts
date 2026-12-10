#!/usr/bin/env node

import { hardenOmegaEntryPoint } from "@omega/core";
import { runTerminalBenchOfficialCampaignCommand } from "./official-campaign-command.js";

// Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
hardenOmegaEntryPoint({ entry: "omega-terminal-bench-official-campaign" });

void runTerminalBenchOfficialCampaignCommand(process.argv.slice(2)).then((exitCode) => {
  process.exitCode = exitCode;
});
