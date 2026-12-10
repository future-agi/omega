// What a save says when the server does not reload its worker on a change (`reload: "off"`): one calm line. Under
// omega dev the person restarts it; under omega serve there is no hot reload at all, the file is saved on the
// deployment, and a redeploy builds from the project, not from that file.

/** The line under a save when the worker does not reload on its own, for the server the page is connected to. */
export function reloadOffNote(serverName: string | undefined): string {
  return serverName === "omega serve"
    ? "Saved on this deployment. Runs use this code after it restarts; a redeploy from your project replaces it."
    : "omega dev does not reload on its own here; restart it to run the new code.";
}
