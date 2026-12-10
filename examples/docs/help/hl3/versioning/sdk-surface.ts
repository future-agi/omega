// help/versioning: the value exports of @omega/sdk that its surface test pins. Adding or removing
// one without changing this list fails that test, so the list is the SDK's surface.
import * as sdk from "@omega/sdk";
import { PUBLIC_SDK_VALUE_EXPORTS } from "@omega/sdk";

export async function main() {
  const pinned = [...PUBLIC_SDK_VALUE_EXPORTS].sort(); // (1)
  const exported = Object.keys(sdk)
    .filter((name) => name !== "PUBLIC_SDK_VALUE_EXPORTS")
    .sort();
  const same = JSON.stringify(pinned) === JSON.stringify(exported); // (2)
  console.log(`pinned: ${pinned.length}, exported: ${exported.length}, same: ${same}`);
  for (const name of pinned) console.log(`  ${name}`);
  return { pinned, exported, same };
}

if (process.argv[1] === import.meta.filename) await main();
