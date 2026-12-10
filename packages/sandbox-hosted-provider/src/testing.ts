/**
 * Keyless stand-ins for Daytona and E2B, for testing your own agent code without an account. Each
 * starts an HTTP server on localhost that speaks the same REST shapes as the service and runs
 * commands for real with the local `sh` inside a throwaway HOME. Node-only. They check the API key
 * they are started with, so a wrong key fails the way the real service does. Point a provider at
 * them with `apiUrl` (Daytona) or `apiUrl` and `envdUrl` (E2B).
 */
export { startFakeDaytona, type FakeDaytona, type Injected, type RecordedRequest } from "./fake-daytona.fixture.js";
export { startFakeE2B, type E2BRequest, type FakeE2B } from "./fake-e2b.fixture.js";
