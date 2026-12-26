/** The higher of two risks, with the factors of both. */
export function higherRisk<
  Level extends string,
  Risk extends { readonly level: Level; readonly factors: readonly string[] },
>(first: Risk, second: Risk, order: Readonly<Record<Level, number>>): Risk {
  const [high, low] = order[second.level] > order[first.level] ? [second, first] : [first, second];
  return { ...high, factors: [...new Set([...high.factors, ...low.factors])] };
}
