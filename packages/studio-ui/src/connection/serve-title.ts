// The title of omega serve's key card: one source for both cards that ask for its token, the reconnect card
// (reconnect-copy.ts, ReconnectView.tsx) and the key card with the token facts (key-facts-copy.ts, KeyFacts.tsx). It sits
// apart from both so the reconnect card shows it without loading the facts, which load with the 401 that calls for them.
// The serve docs and the agents journey (examples/journeys/agents) read these words.
export const SERVE_TITLE = "Studio needs the server token.";
