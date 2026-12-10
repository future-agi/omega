// A declared JSON Schema as a read-only tree: each property is a native <details>, so it opens and closes from the
// keyboard and reads to a screen reader without script. Only what the schema states is shown (names, types, required
// markers, descriptions, allowed values); nothing is inferred and no value is ever rendered as markup.

import type { ReactElement } from "react";

type Json = unknown;
type Schema = Readonly<Record<string, Json>>;

const MAX_DEPTH = 8;
const own = (schema: Schema, key: string): Json => (Object.hasOwn(schema, key) ? schema[key] : undefined);
const isSchema = (value: Json): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: Json): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The type words a schema states: "string", "string | null", "array of integer", "one of 2 shapes", or "any". */
export function typeWords(schema: Schema): string {
  const type = own(schema, "type");
  const words = (Array.isArray(type) ? type : type === undefined ? [] : [type]).filter((item): item is string => typeof item === "string");
  if (words.length === 0) {
    const ref = text(own(schema, "$ref"));
    if (ref !== undefined) return ref.slice(ref.lastIndexOf("/") + 1);
    for (const key of ["anyOf", "oneOf"]) {
      const choices = own(schema, key);
      if (Array.isArray(choices) && choices.length > 0) return choices.map((choice) => (isSchema(choice) ? typeWords(choice) : "any")).join(" | ");
    }
    return own(schema, "const") !== undefined ? "constant" : "any";
  }
  const items = own(schema, "items");
  return words.map((word) => (word === "array" && isSchema(items) ? `array of ${typeWords(items)}` : word)).join(" | ");
}

interface Child { readonly name: string; readonly schema: Schema; readonly required: boolean }

function childrenOf(schema: Schema): readonly Child[] {
  const properties = own(schema, "properties");
  const required = own(schema, "required");
  const requiredNames = new Set(Array.isArray(required) ? required.filter((item): item is string => typeof item === "string") : []);
  const found: Child[] = [];
  if (isSchema(properties)) {
    for (const [name, value] of Object.entries(properties)) found.push({ name, schema: isSchema(value) ? value : {}, required: requiredNames.has(name) });
  }
  const items = own(schema, "items");
  if (isSchema(items) && found.length === 0) found.push({ name: "items", schema: items, required: false });
  return found;
}

function Row({ name, schema, required, depth }: Child & { readonly depth: number }): ReactElement {
  const description = text(own(schema, "description"));
  const allowed = own(schema, "enum");
  const kids = depth < MAX_DEPTH ? childrenOf(schema) : [];
  const head = (
    <>
      <span className="schema-name">{name}</span>
      <span className="schema-type quiet">{typeWords(schema)}</span>
      {required && <span className="schema-required" data-testid="schema-required">required</span>}
    </>
  );
  const detail = (
    <>
      {description !== undefined && <p className="schema-description">{description}</p>}
      {Array.isArray(allowed) && allowed.length > 0 && <p className="schema-enum quiet">One of: {allowed.map((item) => JSON.stringify(item)).join(", ")}</p>}
      {kids.length > 0 && <ul className="schema-children">{kids.map((kid) => <li key={kid.name}><Row {...kid} depth={depth + 1} /></li>)}</ul>}
    </>
  );
  const open = description !== undefined || (Array.isArray(allowed) && allowed.length > 0) || kids.length > 0;
  return open
    ? <details className="schema-node" data-testid="schema-node"><summary>{head}</summary>{detail}</details>
    : <div className="schema-node schema-leaf" data-testid="schema-node"><span className="schema-leaf-head">{head}</span></div>;
}

/** The tree of one schema: its own type and description on top, then its properties. */
export function SchemaTree({ schema }: { readonly schema: Schema }): ReactElement {
  const description = text(own(schema, "description"));
  const kids = childrenOf(schema);
  return (
    <div className="schema-tree" data-testid="schema-tree">
      <p className="schema-root"><span className="schema-type">{typeWords(schema)}</span></p>
      {description !== undefined && <p className="schema-description">{description}</p>}
      {kids.length > 0 && <ul className="schema-children">{kids.map((kid) => <li key={kid.name}><Row {...kid} depth={1} /></li>)}</ul>}
    </div>
  );
}
