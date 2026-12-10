// Fix round 6, finding 4: which names a statement declares as type parameters, and which it only
// passes as type arguments.
import assert from "node:assert/strict";
import { test } from "node:test";
import { typeParameterNames } from "./type-parameters.mjs";

const names = (code) => [...typeParameterNames(code)].sort();

test("type parameters of functions, methods, signatures and type declarations are found", () => {
  assert.deepEqual(names("export function connect<ConnectOptions extends object>(options: ConnectOptions): void;"), ["ConnectOptions"]);
  assert.deepEqual(names("run?<T, const U extends readonly string[] = []>(input: T): U;"), ["T", "U"]);
  assert.deepEqual(names("export interface Box<in out T extends { a: string } = { a: \"x\" }> {"), ["T"]);
  assert.deepEqual(names("export declare class Store<K, V extends Map<K, string>> {"), ["K", "V"]);
  assert.deepEqual(names("export type Pick2<T, K extends keyof T> = {"), ["K", "T"]);
  assert.deepEqual(names("readonly map: <A>(value: A) => A;"), ["A"]);
  assert.deepEqual(names("new <Ctx>(context: Ctx): Thing;"), ["Ctx"]);
  assert.deepEqual(names("<R = (input: string) => number>(handler: R): void;"), ["R"], "an arrow in a default is not the list's end");
  assert.deepEqual(names("exportBundle<T = OmegaJsonValue>(agentName: string, query?: {\n    evidence?: boolean;\n}): Promise<T>;"), ["T"]);
});

test("type arguments declare nothing", () => {
  assert.deepEqual(names("export function connect(options: ConnectOptions): Promise<ConnectOptions>;"), []);
  assert.deepEqual(names("readonly cache: Map<string, Array<ConnectOptions>>;"), []);
  assert.deepEqual(names("export interface Thing extends Base<ConnectOptions> {"), []);
  assert.deepEqual(names("readonly label: \"a<b>(c\";"), [], "a string literal is not code");
});
