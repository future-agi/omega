// `omega web` refusing requests with 403, for the Deploy troubleshooting page: the built CLI serves
// on a free loopback port with the echo model, and this script sends it two requests a browser page
// on another site, or a DNS-rebinding page, would send. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { rm } from "node:fs/promises";
import { call, cleanEnv, startOmegaWeb, tempDir } from "../../../../deploy/web-gui/omega-web.ts";

export async function main(): Promise<string[]> {
  const dir = await tempDir("omega-hl2-web-");
  const web = await startOmegaWeb(["--port", "0"], cleanEnv(dir), dir);
  try {
    const own = await call(web, { path: "/" });
    const crossSite = await call(web, { path: "/", headers: { origin: "https://evil.example" } });
    const rebound = await call(web, { path: "/", headers: { host: "evil.example" } });
    return [
      `own page:        ${own.status}`,
      `other origin:    ${crossSite.status} ${crossSite.text}`,
      `other Host name: ${rebound.status} ${rebound.text}`
    ];
  } finally {
    await web.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
