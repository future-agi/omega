// Test helper for the rotation examples: three daily checks of the FX desk's card. On Monday the
// publisher is mid-rotation: its key server lists fx-2026 and fx-2027 and the card carries a
// signature from each. On Tuesday it drops fx-2026, so the card is signed with fx-2027 alone and
// one key is left. Wednesday is the same as Tuesday.
import type { JsonObject } from "@omega/core";
import { octJwk, signCard } from "../signatures/sign-card.ts";
import type { Check } from "./history.ts";

const OLD = { kid: "fx-2026", secret: "fx-desk-card-signing-secret-2026" };
const NEW = { kid: "fx-2027", secret: "fx-desk-card-signing-secret-2027" };

const CARD = {
  name: "fx-desk",
  description: "Quotes currency conversions at today's rate.",
  version: "1.0.0",
  protocolVersion: "0.3.0",
  url: "http://127.0.0.1:4100/a2a",
  capabilities: { streaming: true, pushNotifications: true },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "fx-quote", name: "FX quote", description: "Convert an amount.", tags: ["fx"] }]
};

const both = { keys: [octJwk(OLD.kid, OLD.secret), octJwk(NEW.kid, NEW.secret)] };
const newOnly = { keys: [octJwk(NEW.kid, NEW.secret)] };

export function days(): Check[] {
  const signed = (key: typeof OLD) => signCard(CARD, key) as JsonObject;
  const signatures = [signed(OLD), signed(NEW)].flatMap((card) => card.signatures as JsonObject[]);
  const dual = { ...CARD, signatures };
  return [
    { observedAt: "2026-09-21T09:00:00.000Z", card: dual as JsonObject, jwks: both },
    { observedAt: "2026-09-22T09:00:00.000Z", card: signed(NEW), jwks: newOnly },
    { observedAt: "2026-09-23T09:00:00.000Z", card: signed(NEW), jwks: newOnly }
  ];
}
