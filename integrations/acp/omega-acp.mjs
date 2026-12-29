#!/usr/bin/env node
// Omega Agent Client Protocol (ACP) stdio launcher for Zed, Neovim, JetBrains, Emacs, and VS Code.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const acpModulePath = path.resolve(here, "../../packages/agent-server/dist/acp-server.js");

const {
  startStdioAcpServer,
  createOmegaAcpBackend,
  createDefaultAcpBackend,
  defaultAcpSessionDirectory,
} = await import(pathToFileURL(acpModulePath).href);

const useEchoTest =
  process.argv.includes("--echo-test") || process.env.OMEGA_ACP_ECHO_TEST === "1";

startStdioAcpServer({
  serverName: "omega-acp",
  serverVersion: "0.1.0",
  backend: useEchoTest ? createDefaultAcpBackend() : createOmegaAcpBackend(),
  // An editor that restarts the server can load its sessions again, as with `omega acp`.
  ...(useEchoTest ? {} : { sessionDir: defaultAcpSessionDirectory() }),
});
