---
"@omega/core": minor
"@omega/cli": patch
---

Added: `isNonPublicHostname` (loopback, private, link-local, metadata or empty host) and `sandboxHomeShorthandRefusal` are exported from `@omega/core`.

Fixed: a sandbox path that starts with `~` is refused with a clear reason instead of writing into a folder named `~` inside the workspace. In chat, file tools refuse such a path before any approval card; a `web_fetch` whose targets Omega's fetcher always refuses gets no card; a recursive `file_delete` card says it deletes everything under the path; the web fetch artifact-write card explains itself and offers once or deny only; a tool call held on an approval card reads "awaiting approval" instead of "queued"; moving to an approve choice on a card whose hidden lines are not reviewed yet says why; and the `readonly` and `ci-strict` profile descriptions say the network is off for the shell only.
