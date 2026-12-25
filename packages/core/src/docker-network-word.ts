const said = new Set<string>();

/**
 * The network of a Docker sandbox: `"full"` when it is not set, a known word in any case, and `"none"` for anything else.
 * Docker would give a container its usual network for a word that it is not told about. One warning names the value.
 */
export function dockerNetworkWord(value: unknown): "none" | "egress" | "full" {
  if (value === undefined || value === null) return "full";
  const word = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (word === "none" || word === "egress" || word === "full") return word;
  const shown =
    typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : `a ${typeof value}`;
  const text = `Docker sandbox network is ${shown}, which Omega does not know, so the container gets no network. Write "full" or "none".`;
  if (!said.has(text)) {
    said.add(text);
    process.emitWarning(text, {
      type: "OmegaSandboxWarning",
      code: "OMEGA_DOCKER_SANDBOX_NETWORK",
    });
  }
  return "none";
}
