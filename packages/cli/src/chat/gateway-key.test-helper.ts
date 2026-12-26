/**
 * A made-up key of the form that the gateway's one key has: `sk-agentcc-` and 16 characters or more in all. Core takes nothing
 * else in AGENTCC_API_KEY for a gateway key, so a test with a value like "key" shows nothing about it.
 */
export const GATEWAY_TEST_KEY = ["sk", "agentcc", "test", "fixture", "12345678"].join("-");
