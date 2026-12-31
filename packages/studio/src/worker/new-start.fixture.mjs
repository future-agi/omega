// Test worker only (new-start-looks-afresh.test.ts): says whether the file was still there when it ran, and ends. A worker
// starts from inside the package alone, so this one lives here.
import { existsSync, writeFileSync } from "node:fs";

writeFileSync(process.env.NEW_START_SEEN, String(existsSync(process.env.NEW_START_SCAN)));
process.exit(3);
