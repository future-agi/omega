/**
 * Whether `target` holds `key` as a member that can never change. A Proxy over `target` has to answer with that very value: JavaScript refuses any other
 * answer, a bound copy of the function included. Such members are the store's own closures, so they need no binding.
 */
export function isFixedMember(target: object, key: PropertyKey): boolean {
  const own = Reflect.getOwnPropertyDescriptor(target, key);
  return own !== undefined && own.configurable === false && own.writable === false;
}
