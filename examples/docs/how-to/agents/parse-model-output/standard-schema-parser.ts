// "Parse model output": standardSchemaParser with a Zod 4 schema.
import { standardSchemaParser } from "@omega/core";
import { z } from "zod/v4";

const Contact = z.object({ name: z.string(), email: z.email(), tags: z.array(z.string()).default([]) });
const contactParser = standardSchemaParser(Contact, { jsonSchema: z.toJSONSchema(Contact, { io: "input" }) });

const contact = await contactParser.parse('Saved: {"name": "Ada Lovelace", "email": "ada@example.com"}');
// contact is { name: "Ada Lovelace", email: "ada@example.com", tags: [] }

export { contact, contactParser };
