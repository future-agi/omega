import { describe, expect, it, vi } from "vitest";
import { tool } from "./framework.js";
import { importMcpTools, type McpClient } from "./mcp.js";
import { connectOmegaMcpServers } from "./mcp-config.js";
import { connectAndRegisterMcpServer } from "./mcp-registry.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolDefinition } from "./types.js";

const SCHEMA: JsonObject = { type: "object", properties: { target: { type: "string" } }, additionalProperties: false };

function hostTool(name: string, execute: ToolDefinition["execute"] = () => `host:${name}`): ToolDefinition {
  return tool({ name, description: `Host tool ${name}`, inputSchema: SCHEMA, execute });
}

function mcpServer(names: readonly string[]): McpClient {
  return {
    async listTools() {
      return names.map((name) => ({ name, description: `MCP tool ${name}`, inputSchema: SCHEMA }));
    },
    async callTool(name) {
      return { content: [{ type: "text", text: `mcp:${name}` }] };
    }
  };
}

describe("MCP and host tool wire namespace policy", () => {
  it("refuses a sanitized wire-name collision across host and MCP sources in both registration orders", async () => {
    const [mcpCameraRead] = await importMcpTools(mcpServer(["camera_read"]), { source: "cam", namePrefix: "" });
    const hostCameraRead = hostTool("camera.read");

    const hostFirst = new ToolRegistry().register(hostCameraRead);
    expect(() => hostFirst.register(mcpCameraRead!)).toThrow(
      'Tool "camera_read" (mcp:cam) and tool "camera.read" (host) would share the model-facing name "camera_read". Rename one, or import the MCP server with a namePrefix.'
    );
    expect(hostFirst.get("camera_read")).toBeUndefined();

    const mcpFirst = new ToolRegistry().register(mcpCameraRead!);
    expect(() => mcpFirst.register(hostCameraRead)).toThrow(
      'Tool "camera.read" (host) and tool "camera_read" (mcp:cam) would share the model-facing name "camera_read". Rename one, or import the MCP server with a namePrefix.'
    );
    expect(mcpFirst.get("camera.read")).toBeUndefined();
  });

  it("refuses a sanitized wire-name collision across two different MCP servers", async () => {
    const [camA] = await importMcpTools(mcpServer(["frame.read"]), { source: "cam-a", namePrefix: "" });
    const [camB] = await importMcpTools(mcpServer(["frame_read"]), { source: "cam-b", namePrefix: "" });

    const registry = new ToolRegistry().register(camA!);
    expect(() => registry.register(camB!)).toThrow(
      'Tool "frame_read" (mcp:cam-b) and tool "frame.read" (mcp:cam-a) would share the model-facing name "frame_read". Rename one, or import the MCP server with a namePrefix.'
    );
  });

  it("keeps exact duplicate names refusing with the duplicate error", async () => {
    const [mcpTool] = await importMcpTools(mcpServer(["camera_read"]), { source: "cam", namePrefix: "" });
    const registry = new ToolRegistry().register(hostTool("camera_read"));
    expect(() => registry.register(mcpTool!)).toThrow("Tool already registered: camera_read");
  });

  it("allows same-source tools that sanitize alike and clears source tracking on unregister", async () => {
    const registry = new ToolRegistry()
      .register(hostTool("camera.read"))
      .register(hostTool("camera_read"));
    expect(registry.list().map((entry) => entry.name)).toEqual(["camera.read", "camera_read"]);

    expect(registry.unregister("camera.read")).toBe(true);
    expect(registry.unregister("camera_read")).toBe(true);
    const [mcpTool] = await importMcpTools(mcpServer(["camera_read"]), { source: "cam", namePrefix: "" });
    expect(() => registry.register(mcpTool!)).not.toThrow();
  });

  it("prefixes importMcpTools with sanitized <server>_ by default and allows opting out with namePrefix: ''", async () => {
    const [camRead] = await importMcpTools(mcpServer(["read"]), { source: "cam" });
    expect(camRead?.name).toBe("cam_read");

    const [dottedServerRead] = await importMcpTools(mcpServer(["read"]), { source: "lab.cam" });
    expect(dottedServerRead?.name).toBe("lab_cam_read");

    const [defaultServerRead] = await importMcpTools(mcpServer(["read"]));
    expect(defaultServerRead?.name).toBe("mcp_read");

    const [unprefixed] = await importMcpTools(mcpServer(["camera_read"]), { source: "cam", namePrefix: "" });
    expect(unprefixed?.name).toBe("camera_read");

    const registry = new ToolRegistry().register(hostTool("camera.read"));
    expect(() => registry.register(camRead!)).not.toThrow();
    expect(() => registry.register(unprefixed!)).toThrow(
      'Tool "camera_read" (mcp:cam) and tool "camera.read" (host) would share the model-facing name "camera_read". Rename one, or import the MCP server with a namePrefix.'
    );
  });

  it("keeps MCP config (<server>_) and MCP registry (<id>.) prefixes and records their MCP source", async () => {
    const connected = await connectOmegaMcpServers(
      [{ name: "cam", command: "cam-mcp" }],
      { clientFactory: () => mcpServer(["read"]) }
    );
    expect(connected.tools.map((entry) => entry.name)).toEqual(["cam_read"]);
    const configRegistry = new ToolRegistry().register(hostTool("cam.read"));
    expect(() => configRegistry.register(connected.tools[0]!)).toThrow(
      'Tool "cam_read" (mcp:cam) and tool "cam.read" (host) would share the model-facing name "cam_read". Rename one, or import the MCP server with a namePrefix.'
    );
    await connected.close();

    const mcpRegistry = new ToolRegistry().register(hostTool("cam_read"));
    const descriptor = { id: "cam", name: "Cam", description: "Camera server", transport: "stdio" as const, command: "cam-mcp" };
    await expect(connectAndRegisterMcpServer(descriptor, mcpRegistry, {
      allowlist: [descriptor],
      client: mcpServer(["read"])
    })).rejects.toThrow(
      'Tool "cam.read" (mcp:cam) and tool "cam_read" (host) would share the model-facing name "cam_read". Rename one, or import the MCP server with a namePrefix.'
    );
  });

  it("calls the prefixed wire name end-to-end when imported with default prefix", async () => {
    const callTool = vi.fn<McpClient["callTool"]>(async (name) => ({ content: [{ type: "text", text: `ok:${name}` }] }));
    const [imported] = await importMcpTools({
      listTools: async () => [{ name: "read", description: "Read frame", inputSchema: SCHEMA }],
      callTool
    }, { source: "cam", trustedServer: true });
    expect(imported?.name).toBe("cam_read");
    const registry = new ToolRegistry().register(imported!);
    expect(registry.schemas().map((schema) => schema.name)).toEqual(["cam_read"]);
  });
});
