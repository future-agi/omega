const SURFACES = [
  { id: "composer", patterns: [/type a task/giu, /what do you want to build/giu] },
  { id: "trust", patterns: [/trust check/giu, /run reduced/giu, /how much of this machine/giu] },
  { id: "onboarding", patterns: [/how do you want to start/giu, /quick setup/giu, /complete setup/giu, /connect a model/giu] },
];

function lastPatternIndex(text, patterns) {
  let last = -1;
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) last = Math.max(last, match.index ?? -1);
  }
  return last;
}

export function detectStartupSurface(value) {
  const text = String(value ?? "");
  const ranked = SURFACES
    .map((surface) => ({ id: surface.id, index: lastPatternIndex(text, surface.patterns) }))
    .sort((left, right) => right.index - left.index);
  return ranked[0]?.index >= 0 ? ranked[0].id : "unknown";
}
