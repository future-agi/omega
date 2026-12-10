"""Translate Harbor 0.24.0 MCP configs to OmegaMcpServerConfig-shaped dicts."""


def harbor_mcp_to_omega(mcp_servers) -> list[dict] | None:
    """Map validated configs without importing Harbor or starting any servers."""
    if not mcp_servers:
        return None

    servers = []
    for server in mcp_servers:
        config = {"name": server.name, "trusted": False, "enabled": True}
        if server.transport == "stdio":
            config.update(command=server.command, args=list(server.args))
        elif server.transport == "sse":
            raise ValueError("legacy SSE MCP transport is not supported by Omega's connector")
        elif server.transport == "streamable-http":
            config["url"] = server.url
        else:
            raise ValueError(f"Unknown MCP transport: {server.transport!r}")
        servers.append(config)
    return servers
