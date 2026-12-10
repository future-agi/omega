import { afterEach } from "vitest";

// Drafts are kept by question id for the life of the page; a test starts with none. The module is loaded here, after the
// case, so it is the one the case itself used (with that case's mocks).
afterEach(async () => { (await import("./src/interrupts/kept-drafts.js")).clearAllDrafts(); });
