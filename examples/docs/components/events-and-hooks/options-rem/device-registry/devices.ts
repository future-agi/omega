// CreateDeviceRegistryOptions, DeviceMountInput and DeviceFilter: build a device registry, mount
// the model providers, and list them by class, health and attributes.
import { createDeviceRegistry, type DeviceChangeEvent, type DeviceFilter } from "@omega/core";

export async function main() {
  let tick = 0;
  const devices = createDeviceRegistry({
    seed: [{ id: "openai:gpt-4o-mini", class: "model", name: "OpenAI" }], // (1)
    nowIso: () => `2026-09-01T09:00:0${tick++}.000Z` // (2)
  });
  const events: string[] = [];
  devices.onChange((event: DeviceChangeEvent) => events.push(`${event.kind} ${event.node.id}`));

  devices.mount({
    id: "anthropic:claude-sonnet-4-6", // (3)
    class: "model",
    name: "Anthropic",
    attributes: { vendor: "anthropic", streaming: true },
    health: "degraded"
  });
  devices.mount({ id: "sandbox:local", class: "sandbox", name: "Local sandbox" });
  let duplicate = "";
  try {
    devices.mount({ id: "sandbox:local", class: "sandbox", name: "Again" }); // (4)
  } catch (error) {
    duplicate = (error as Error).message;
  }

  const ids = (filter?: DeviceFilter) => devices.list(filter).map((device) => device.id);
  return {
    models: ids({ class: "model" }), // (5)
    healthy: ids({ health: "up" }),
    streaming: ids({ attributes: { streaming: true } }),
    streamingAsText: ids({ attributes: { streaming: "true" } }), // (6)
    mountedAt: devices.get("openai:gpt-4o-mini")?.mountedAt,
    duplicate,
    events
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
