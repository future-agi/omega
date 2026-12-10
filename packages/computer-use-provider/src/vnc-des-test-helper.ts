/**
 * A test-only VNC authentication client: RFB 3.8 security type 2 answers a 16-byte challenge with two DES-ECB blocks keyed by
 * the password (8 bytes, each byte's bits reversed). OpenSSL 3 ships DES only in its legacy provider, so DES is written out here.
 */
import { connect } from "node:net";

const IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
const FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
const E = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,24,25,26,27,28,29,28,29,30,31,32,1];
const P = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
const PC1 = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
const PC2 = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
const SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const S = [
  [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
  [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
  [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
  [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
  [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
  [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
  [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
  [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11]
];

const bits = (bytes: readonly number[]): number[] => bytes.flatMap((byte) => Array.from({ length: 8 }, (_, index) => (byte >> (7 - index)) & 1));
const permute = (input: readonly number[], table: readonly number[]): number[] => table.map((position) => input[position - 1]!);
const rotateLeft = (input: readonly number[], count: number): number[] => [...input.slice(count), ...input.slice(0, count)];

function subkeys(key: readonly number[]): number[][] {
  const permuted = permute(bits(key), PC1);
  let left = permuted.slice(0, 28);
  let right = permuted.slice(28);
  return SHIFTS.map((shift) => {
    left = rotateLeft(left, shift);
    right = rotateLeft(right, shift);
    return permute([...left, ...right], PC2);
  });
}

function encryptBlock(block: readonly number[], keys: readonly number[][]): number[] {
  const permuted = permute(bits(block), IP);
  let left = permuted.slice(0, 32);
  let right = permuted.slice(32);
  for (const key of keys) {
    const mixed = permute(right, E).map((bit, index) => bit ^ key[index]!);
    const substituted: number[] = [];
    for (let box = 0; box < 8; box += 1) {
      const chunk = mixed.slice(box * 6, box * 6 + 6);
      const row = chunk[0]! * 2 + chunk[5]!;
      const column = chunk[1]! * 8 + chunk[2]! * 4 + chunk[3]! * 2 + chunk[4]!;
      const value = S[box]![row * 16 + column]!;
      substituted.push((value >> 3) & 1, (value >> 2) & 1, (value >> 1) & 1, value & 1);
    }
    const next = permute(substituted, P).map((bit, index) => bit ^ left[index]!);
    left = right;
    right = next;
  }
  const output = permute([...right, ...left], FP);
  return Array.from({ length: 8 }, (_, index) => output.slice(index * 8, index * 8 + 8).reduce((byte, bit) => byte * 2 + bit, 0));
}

/** The 16-byte response to a VNC authentication challenge. */
export function vncAuthResponse(password: string, challenge: Uint8Array): Buffer {
  const key = Array.from({ length: 8 }, (_, index) => {
    const byte = index < password.length ? password.charCodeAt(index) : 0;
    let reversed = 0;
    for (let bit = 0; bit < 8; bit += 1) reversed |= ((byte >> bit) & 1) << (7 - bit);
    return reversed;
  });
  const keys = subkeys(key);
  const blocks = [0, 8].map((offset) => encryptBlock(Array.from(challenge.subarray(offset, offset + 8)), keys));
  return Buffer.from(blocks.flat());
}

/** Connects, runs RFB 3.8 security type 2 with `password`, and returns what the server said: `ok` for a SecurityResult of 0. */
export function vncAuthenticate(port: number, password: string, timeoutMs = 20_000): Promise<{ readonly ok: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let buffer = Buffer.alloc(0);
    let step = 0;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("VNC authentication timed out")); }, timeoutMs);
    const finish = (result: { readonly ok: boolean }) => { clearTimeout(timer); socket.destroy(); resolve(result); };
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("close", () => { if (step < 4) finish({ ok: false }); });
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (step === 0 && buffer.length >= 12) {
        buffer = buffer.subarray(12);
        socket.write("RFB 003.008\n");
        step = 1;
      }
      if (step === 1 && buffer.length >= 1) {
        const count = buffer[0]!;
        if (count === 0 || buffer.length < 1 + count) return;
        const types = [...buffer.subarray(1, 1 + count)];
        buffer = buffer.subarray(1 + count);
        if (!types.includes(2)) { finish({ ok: false }); return; }
        socket.write(Buffer.from([2]));
        step = 2;
      }
      if (step === 2 && buffer.length >= 16) {
        socket.write(vncAuthResponse(password, buffer.subarray(0, 16)));
        buffer = buffer.subarray(16);
        step = 3;
      }
      if (step === 3 && buffer.length >= 4) {
        step = 4;
        finish({ ok: buffer.readUInt32BE(0) === 0 });
      }
    });
  });
}
