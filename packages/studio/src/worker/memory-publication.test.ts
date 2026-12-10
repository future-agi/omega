import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createGuardedChannel } from "../boundary/guarded-channel.js";
import type { BootstrapCapability } from "../boundary/contracts.js";
import { STUDIO_IPC_PROTOCOL, type StudioIpcChannel } from "./ipc.js";
import type { StudioMemoryCreate, StudioMemoryUpdate } from "@omega/studio-protocol";

type MemoryMutation = { readonly kind: "create"; readonly body: StudioMemoryCreate } |
  { readonly kind: "update"; readonly id: string; readonly body: StudioMemoryUpdate } | { readonly kind: "delete"; readonly id: string };

const lifecycle = vi.hoisted(() => ({ assertServing: vi.fn(), assertOpen: vi.fn() }));
vi.mock("../boundary/private-runtime-bridge.js", () => ({ lifecycleFor: () => lifecycle }));

const mutations: readonly (MemoryMutation | undefined)[] = [undefined,
  { kind: "create", body: { content: "Preference", scope: "session" } },
  { kind: "update", id: "memory-one", body: { content: "Updated" } }, { kind: "delete", id: "memory-one" }];

it.each(mutations)("memory replies use the worker serving-state gate for %j", (mutation) => {
  lifecycle.assertServing.mockClear();
  lifecycle.assertOpen.mockClear();
  const raw = new EventEmitter() as EventEmitter & StudioIpcChannel;
  raw.send = vi.fn(() => true);
  const channel = createGuardedChannel({} as BootstrapCapability, raw);
  channel.on("message", () => undefined);
  raw.emit("message", { p: STUDIO_IPC_PROTOCOL, t: "call", id: 1, m: "listMemory", d: { entryId: "native", identity: {}, ...(mutation === undefined ? {} : { mutation }) } });
  channel.send({ p: STUDIO_IPC_PROTOCOL, t: "ok", id: 1, d: { available: true, records: [] } });
  expect(lifecycle.assertServing).toHaveBeenCalledOnce();
  expect(lifecycle.assertOpen).not.toHaveBeenCalled();
});
