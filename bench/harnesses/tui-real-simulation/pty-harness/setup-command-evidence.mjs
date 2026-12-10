export function setupCommandReceiptMatches(command, output) {
  const normalizedCommand = String(command ?? "").trim().toLowerCase();
  const text = String(output ?? "");
  if (normalizedCommand.startsWith("/verbose ")) {
    const mode = normalizedCommand.slice("/verbose ".length).trim();
    return mode.length > 0 && new RegExp(`output mode:\\s*${mode}\\b`, "iu").test(text);
  }
  if (normalizedCommand.startsWith("/route ")) {
    const route = normalizedCommand.slice("/route ".length).trim();
    return route.length > 0 && new RegExp(`workflow\\s*->\\s*${route}\\b`, "iu").test(text);
  }
  if (normalizedCommand.startsWith("/effort ")) {
    const effort = normalizedCommand.slice("/effort ".length).trim();
    return effort.length > 0 && new RegExp(`effort:\\s*effort=${effort}\\b`, "iu").test(text);
  }
  return false;
}
