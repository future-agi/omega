#!/usr/bin/env node
import { hardenOmegaEntryPoint } from "@omega/core";
import { runOmegaAgentsCli } from "./agents/cli.js";
// Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
hardenOmegaEntryPoint({ entry: "omega-agents" });
process.exitCode = await runOmegaAgentsCli(process.argv.slice(2));
