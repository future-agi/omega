// A teammate's forged tool, saved in the store the team shares: what a governed toolkit built on that
// store attaches when it is built.
import { InMemoryForgedToolStore, makeForgedToolRecord } from "@omega/core";
import { SLUGIFY_CODE } from "../forge-approval/builder-model.ts";

export function teamStore(): InMemoryForgedToolStore {
  return new InMemoryForgedToolStore([
    makeForgedToolRecord({ name: "slugify", description: "Turn a title into a URL slug.", code: SLUGIFY_CODE })
  ]);
}
