// Type contract: StudioMemoryRecordKind is @omega/core's MemoryKind, value for value; the file fails `tsc` when they differ.
import type { MemoryKind } from "@omega/core";
import type { StudioMemoryRecordKind } from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const memoryKindsMatch: Same<StudioMemoryRecordKind, MemoryKind> = true;
