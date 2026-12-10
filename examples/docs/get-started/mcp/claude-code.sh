# Claude Code: run this once from the root of your Omega checkout.
# --scope user makes the docs available in every project on this machine.
claude mcp add --transport stdio --scope user omega-docs -- node "$PWD/scripts/docs/mcp/server.mjs" --auto-build
