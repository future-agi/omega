// Internal schema of the opt-in managed recovery reducer; not the legacy on-disk schema.
export const phases = ["none", "active", "candidate-reserved", "candidate-bound", "activating", "retiring"] as const;
export const events = ["reserve", "bound", "ready", "receipt", "publish", "receipt-unknown", "candidate-dead", "old-retired", "teardown", "ordinary-redeploy-over-managed", "legacy-import"] as const;
export type Phase = typeof phases[number];
export type Kind = typeof events[number];
export type Rule = "R" | "B" | "BT" | "Q" | "J" | "C" | "P" | "D" | "F" | "T" | "T0" | "O" | "O0" | "OD" | "L" | "U" | "X";
export const table: Record<Phase, readonly Rule[]> = {
  none: ["R","X","X","X","X","U","X","X","T0","O0","L"],
  active: ["R","X","J","C","X","U","D","X","T","O","X"],
  "candidate-reserved": ["X","B","X","C","X","U","D","X","T","X","X"],
  "candidate-bound": ["X","X","Q","C","X","U","D","X","T","X","X"],
  activating: ["X","X","J","C","P","U","D","X","T","X","X"],
  retiring: ["X","BT","J","C","X","U","D","F","T","OD","L"],
};
export interface Epoch { deployment: string; daemon: string; root: string; volume: string; nonce: string; epoch: number; floor: number }
export interface Plan { key: string; epoch: Epoch; image: string; imageDigest: string; network: string; restartPolicy: "no" | "on-failure" | "unless-stopped" | "always";
  port: number; credential: string; credentialDigest: string; revision: number; control: string }
export interface Boot { plan: Plan; id: string; runtime: string; incarnation: string }
export interface Admission { generation: number; owner: Boot | null }
export interface Request { operation: string; expected: Admission; target: Boot; ticket: string | null }
export interface Receipt { request: Request; generation: number; phase: "active" }
export interface Launch { plan: Plan; id: string | null; predecessor: Boot | null; ticket: string | null }
export interface Slot { plan: Plan; id: string | null; role: "original" | "blocker" }
export type Purpose = "publish" | "abort" | "keep" | "full" | "delete" | "handoff" | "import" | null;
export interface RecordState {
  h: number; fence: number; scope: string; phase: Phase; mode: "ordinary" | "managed"; epoch: Epoch;
  admission: Admission; active: Boot | null; launch: Launch | null; request: Request | null;
  requests: readonly Request[]; receipts: readonly Receipt[]; slots: readonly Slot[]; purpose: Purpose;
  history: readonly Fact[]; usedKeys: readonly string[]; legacy: Fact | null; seal: Fact | null; certificate: Fact | null;
  last: { kind: Kind; evidence: Fact } | null;
}
// Boundary values are decoded as plain JSON data before any rule reads them. Each rule checks its own exact evidence.
export type Fact = Readonly<Record<string, unknown>>;
export interface Envelope { h: number; fence: number; scope: string; pass: string; kind: Kind; evidence: Fact }
export type Intent = { kind: "persist" | "after-durability"; h: number; fence: number; rule: Rule };
export interface Outcome { status: "ACCEPT" | "UNCHANGED" | "REJECT"; record: RecordState; intents: readonly Intent[] }

// One-shot admission intent; only the egress CAS can consume S/n. Never persist as desired state.
export interface ResidualIntent {
  kind: 'admit-once'; verb: 'create' | 'start' | 'ordinary-run' | 'delete-volume' | 'stop-replacement' | 'exclude-replacement-restart' | 'activate';
  key: string; target: Launch | Epoch | Boot | Request; h: number; fence: number; scope: string; epoch: Epoch;
  scopeSerial: number; serial: number;
}

// F writes this off-volume; R may consume only this exact epoch/admission certificate.
export type RetirementCertificate = { kind: 'full'; epoch: Epoch; admission: Admission; operation: string; seal: Fact; deletion: Fact };
// T-seal revokes all previous retirement effects under a new fence. Retrying delete never reseals.
export type DeleteOnlyGrant = { operation: string; epoch: Epoch; fence: number; admission: Admission; preimage: Fact;
  disposition: Fact; requests: readonly Request[]; closure: Fact; discharge: Fact };
