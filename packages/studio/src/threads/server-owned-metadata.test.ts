// Which metadata keys the server owns: a filter naming one matches nothing, and a run's metadata never shows one.
import { describe, expect, it } from "vitest";
import { filterNamesServerOwnedKey, isServerOwnedMetadataKey } from "./server-owned-metadata.js";
import { THREAD_STAMPED_KEY } from "./thread-stamp.js";

describe("server-owned metadata keys", () => {
  it("T45B-SERVER-OWNED-OMEGA-KEYS: the stamp list key and the omega: prefix the serve front reserves are server-owned", () => {
    // thread-stamp.ts: the stamped keys are listed under `omega:stamped`, and the front's stamp or scope may not carry a key starting `omega:`.
    expect(THREAD_STAMPED_KEY).toBe("omega:stamped");
    for (const key of [THREAD_STAMPED_KEY, "omega:owner", "omega:anything"]) expect(isServerOwnedMetadataKey(key), key).toBe(true);
    for (const filter of [{ [THREAD_STAMPED_KEY]: ["tenant"] }, { team: "a", "omega:owner": "x" }]) expect(filterNamesServerOwnedKey(filter), JSON.stringify(filter)).toBe(true);
  });
  it("the existing names and prefix stay server-owned; an ordinary key does not", () => {
    for (const key of ["studioNote", "studio", "workflowApprovals", "workflowResumes", "workflowRunClaim", "threadState"]) expect(isServerOwnedMetadataKey(key), key).toBe(true);
    for (const key of ["team", "tenant", "omega", "omegaX", "user:omega:id", "Studio"]) expect(isServerOwnedMetadataKey(key), key).toBe(false);
  });
});
