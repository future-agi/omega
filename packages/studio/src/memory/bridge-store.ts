// A LangGraph bridge entry's Store, read-only, for the Memory drawer. The bridge client owns the wire, the
// request bounds and the reply cap; Studio adds one app method per entry and maps every outcome to data.

import type { JsonObject } from "@omega/core";
import {
  isBridgeEntryValue, type BridgeStoreItemResult, type BridgeStoreNamespacesResult, type BridgeStoreSearchResult
} from "@omega/studio-adapter-bridge";
import type { StudioEntryBody } from "../project/types.js";

/** One read of the entry Store; the entry id is the loaded entry's own, never the caller's. */
export type StudioBridgeStoreRead =
  | { readonly kind: "namespaces"; readonly prefix: readonly string[]; readonly suffix?: readonly string[]; readonly maxDepth?: number; readonly limit: number; readonly offset: number }
  | { readonly kind: "search"; readonly namespacePrefix: readonly string[]; readonly filter?: JsonObject; readonly limit: number; readonly offset: number }
  | { readonly kind: "item"; readonly namespace: readonly string[]; readonly key: string };
export type StudioBridgeStoreReply = BridgeStoreNamespacesResult | BridgeStoreSearchResult | BridgeStoreItemResult;

/** The app seam store routes read through, in process or through the worker. */
export interface BridgeStoreApp {
  readonly readBridgeStore?: (read: StudioBridgeStoreRead) => Promise<StudioBridgeStoreReply>;
}

function own(value: object, key: string): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Adds `readBridgeStore` to a loaded LangGraph bridge entry's app. Describe declares no Store field: a LangGraph
 * entry that loaded is the static signal, and a child without one answers unsupported per read.
 */
export function withBridgeStore(value: unknown, body: StudioEntryBody): StudioEntryBody {
  if (!isBridgeEntryValue(value) || value.entry.framework !== "langgraph" || value.entry.loadError !== undefined || body.fixture === undefined) return body;
  const { client } = value, entryId = value.entry.id;
  const readBridgeStore = async (read: StudioBridgeStoreRead): Promise<StudioBridgeStoreReply> => {
    if (read === null || typeof read !== "object") return { status: "invalid" };
    const kind = own(read, "kind");
    try {
      if (kind === "namespaces") {
        const suffix = own(read, "suffix"), maxDepth = own(read, "maxDepth");
        return await client.listStoreNamespaces({ entryId, prefix: own(read, "prefix") as readonly string[],
          ...(suffix === undefined ? {} : { suffix: suffix as readonly string[] }), ...(maxDepth === undefined ? {} : { maxDepth: maxDepth as number }),
          limit: own(read, "limit") as number, offset: own(read, "offset") as number });
      }
      if (kind === "search") {
        const filter = own(read, "filter");
        return await client.searchStore({ entryId, namespacePrefix: own(read, "namespacePrefix") as readonly string[],
          ...(filter === undefined ? {} : { filter: filter as JsonObject }), limit: own(read, "limit") as number, offset: own(read, "offset") as number });
      }
      if (kind === "item") return await client.getStoreItem({ entryId, namespace: own(read, "namespace") as readonly string[], key: own(read, "key") as string });
    } catch { return { status: "failed" }; } // The client never throws today; keep transport details private regardless.
    return { status: "invalid" };
  };
  return { ...body, fixture: { ...body.fixture, app: { ...body.fixture.app, readBridgeStore } as unknown as NonNullable<typeof body.fixture.app> } };
}
