/**
 * Reads the bytes a VNC client sends its server (RFB 3.3, 3.7 or 3.8, client to server) as the viewer's WebSocket relays them, for one
 * thing only: the person's input. An input is a KeyEvent with its down flag set, a QEMU extended KeyEvent with its down flag set, or any
 * PointerEvent: a button held, a wheel step, and a pointer move with no button held alike. Of these, a press is every one but a PointerEvent
 * with no button or wheel bit set (a pointer move alone, or the release of the last button held): the reader counts presses apart
 * ({@link RfbClientInput.presses}), since the focus guard after Take over ends at a press and not at a move, and among them the clicks
 * ({@link RfbClientInput.clicks}): a PointerEvent with the left, middle or right button held at the point the pointer event before it was at. So
 * the desktop's pointer is over the window the click lands in; with no such event before it, the pointer may still be anywhere.
 *
 * The reader skips the handshake (the protocol version, the security type the client picks, the 16-byte VNC authentication answer and
 * ClientInit), then each message by its length. It reads nothing it cannot measure: a security type other than none or VNC authentication,
 * a message type it does not know, or a message longer than {@link MAX_HELD_BYTES}, ends the reading; that end, and every chunk after it,
 * counts as an input and a press, so whatever the reading guards (the focus guard after Take over) gives way to the person rather than
 * outlast a press it could not see. A PointerEvent is 6 bytes, or 7 in noVNC's extended form (marker bit 128 of the mask set, then a byte of
 * higher buttons), which noVNC sends only once the server takes the extended mouse buttons pseudo-encoding; so once the client lists that
 * encoding in SetEncodings, a PointerEvent with bit 128 set is read as 7 bytes, and otherwise bit 128 is a button of the 6-byte form.
 */

/** The most bytes the reader holds for one unfinished message: as many as the viewer bridge buffers (2 MiB). Longer ends the reading. */
export const MAX_HELD_BYTES = 2 * 1024 * 1024;

/** The pseudo-encoding with which a client asks for noVNC's 7-byte extended PointerEvent. */
const EXTENDED_MOUSE_BUTTONS = -316;
/** The marker bit of an extended PointerEvent's mask. */
const EXTENDED_MARKER = 0x80;

/** What the reader is waiting for. */
type Stage = "version" | "security" | "auth" | "init" | "messages" | "lost";

/** The left, middle and right button of a PointerEvent's mask; the bits above them are the wheel and the side buttons. */
const CLICK_BUTTONS = 0x07;

/** What one whole unit of the client's bytes is: no input, a pointer move with no button held, a click ({@link CLICK_BUTTONS}), or any other press. */
type Kind = "none" | "move" | "press" | "click";
/** One whole unit of the client's bytes: its length and what it is. */
interface Unit { readonly length: number; readonly kind: Kind; /** Where a PointerEvent is: x and y in one number. */ readonly point?: number }

/** The length of each fixed-size client message, by type: none of them is an input. */
const FIXED_LENGTHS: ReadonlyMap<number, number> = new Map([
  [0, 20], // SetPixelFormat
  [3, 10], // FramebufferUpdateRequest
  [150, 10], // EnableContinuousUpdates
  [250, 4] // xvp
]);

export class RfbClientInput {
  private stage: Stage = "version";
  /** RFB 3.3: the server picks the security type, so the client sends no choice and, for VNC authentication, its answer right away. */
  private version33 = false;
  private pending: Buffer = Buffer.alloc(0);
  /** Whether the client listed {@link EXTENDED_MOUSE_BUTTONS} in its last SetEncodings: a PointerEvent with the marker bit is then 7 bytes. */
  private extendedPointer = false;

  /** How many of the inputs read so far are presses: every input but a pointer move with no button held. */
  private pressCount = 0;
  /** How many of those presses are clicks. */
  private clickCount = 0;
  /** Where the last PointerEvent was, as far as it is known to be where the desktop's pointer is. */
  private point: number | undefined;

  /** Whether the reading has ended at bytes it could not measure (which counted as an input and a press). */
  get lost(): boolean { return this.stage === "lost"; }

  /**
   * How many presses the reader has counted so far, over every {@link RfbClientInput.read}: the inputs less the PointerEvents with no button
   * or wheel bit set. A read carried a press when this grew across it.
   */
  get presses(): number { return this.pressCount; }

  /**
   * How many of the {@link RfbClientInput.presses} hold the left, middle or right button where the pointer already was. A read that cannot be
   * measured is none.
   */
  get clicks(): number { return this.clickCount; }

  /** The desktop's pointer may have been moved by somebody else since (the agent had the desktop): the next click needs a move before it. */
  forgetPoint(): void { this.point = undefined; }

  /** Reads `bytes`, the next client bytes in order, and returns how many inputs they carry (a reading that ended counts one per chunk). */
  read(bytes: Uint8Array): number {
    if (this.stage === "lost") return this.ended(bytes.length > 0 ? 1 : 0);
    this.pending = this.pending.length === 0 ? Buffer.from(bytes) : Buffer.concat([this.pending, bytes]);
    let inputs = 0;
    let offset = 0;
    for (;;) {
      const step = this.step(this.pending, offset);
      if (step === undefined) {
        if (this.pending.length - offset > MAX_HELD_BYTES) return inputs + this.lose();
        break;
      }
      if (step === "lost") return inputs + this.lose();
      offset += step.length;
      if (step.kind !== "none") inputs += 1;
      if (step.kind === "press" || step.kind === "click") this.pressCount += 1;
      if (step.kind === "click" && step.point === this.point) this.clickCount += 1;
      if (step.point !== undefined) this.point = step.point;
    }
    this.pending = this.pending.subarray(offset);
    return inputs;
  }

  /** Ends the reading at bytes it cannot measure: they count as one input and one press. */
  private lose(): number {
    this.stage = "lost";
    this.pending = Buffer.alloc(0);
    return this.ended(1);
  }

  /** Counts `inputs` past the end of the reading as presses as well, and returns them. */
  private ended(inputs: number): number {
    this.pressCount += inputs;
    return inputs;
  }

  /** The next whole unit at `at`; `undefined` when it has not all arrived; `lost` when it cannot be measured. */
  private step(bytes: Buffer, at: number): Unit | "lost" | undefined {
    const left = bytes.length - at;
    if (left <= 0) return undefined;
    switch (this.stage) {
      case "version": {
        if (left < 12) return undefined;
        const version = bytes.toString("latin1", at, at + 12);
        if (!/^RFB \d{3}\.\d{3}\n$/.test(version)) return "lost";
        this.version33 = version === "RFB 003.003\n";
        // RFB 3.3 with VNC authentication: the client's next bytes are its answer. With no authentication it sends ClientInit at once,
        // one byte the reader cannot tell from the answer's first; either way the answer stage measures 16 bytes, so 3.3 only reads on
        // with authentication, the way the shipped desktops serve it (x11vnc with a password).
        this.stage = this.version33 ? "auth" : "security";
        return { length: 12, kind: "none" };
      }
      case "security": {
        const type = bytes[at]!;
        if (type === 1) this.stage = "init";
        else if (type === 2) this.stage = "auth";
        else return "lost";
        return { length: 1, kind: "none" };
      }
      case "auth":
        if (left < 16) return undefined;
        this.stage = "init";
        return { length: 16, kind: "none" };
      case "init":
        this.stage = "messages";
        return { length: 1, kind: "none" };
      case "messages": {
        const next = message(bytes, at, left, this.extendedPointer);
        if (next !== undefined && next !== "lost" && bytes[at] === 2) this.extendedPointer = listsExtendedPointer(bytes, at, next.length);
        return next;
      }
      default:
        return "lost";
    }
  }
}

/** One client message at `at` once the handshake is over. */
function message(bytes: Buffer, at: number, left: number, extendedPointer: boolean): Unit | "lost" | undefined {
  const type = bytes[at]!;
  const declared = declaredLength(bytes, at, left);
  if (declared !== undefined && declared > MAX_HELD_BYTES) return "lost";
  const fixed = FIXED_LENGTHS.get(type);
  if (fixed !== undefined) return left < fixed ? undefined : { length: fixed, kind: "none" };
  switch (type) {
    case 2: { // SetEncodings: a 4-byte header, then 4 bytes per encoding
      if (left < 4) return undefined;
      const length = 4 + 4 * bytes.readUInt16BE(at + 2);
      return left < length ? undefined : { length, kind: "none" };
    }
    case 4: // KeyEvent: down flag at 1
      return left < 8 ? undefined : { length: 8, kind: bytes[at + 1] !== 0 ? "press" : "none" };
    case 5: { // PointerEvent: every one is the person's input; one with a button or wheel bit set is a press, one with none a move
      if (left < 2) return undefined;
      const mask = bytes[at + 1]!;
      const extended = extendedPointer && (mask & EXTENDED_MARKER) !== 0;
      const length = extended ? 7 : 6;
      if (left < length) return undefined;
      const buttons = extended ? (mask & ~EXTENDED_MARKER) | bytes[at + 6]! : mask;
      return { length, kind: buttons === 0 ? "move" : (buttons & CLICK_BUTTONS) !== 0 ? "click" : "press", point: bytes.readUInt32BE(at + 2) };
    }
    case 6: { // ClientCutText: 8-byte header with a signed length (negative for the extended clipboard format), then the text
      if (left < 8) return undefined;
      const length = 8 + Math.abs(bytes.readInt32BE(at + 4));
      return left < length ? undefined : { length, kind: "none" };
    }
    case 248: { // ClientFence: 9-byte header, then up to 64 bytes of payload
      if (left < 9) return undefined;
      const payload = bytes[at + 8]!;
      if (payload > 64) return "lost";
      return left < 9 + payload ? undefined : { length: 9 + payload, kind: "none" };
    }
    case 251: { // SetDesktopSize: 8-byte header, then 16 bytes per screen
      if (left < 8) return undefined;
      const length = 8 + 16 * bytes[at + 6]!;
      return left < length ? undefined : { length, kind: "none" };
    }
    case 255: { // QEMU client message: extended KeyEvent (down flag at 2-3), or audio
      if (left < 2) return undefined;
      const sub = bytes[at + 1]!;
      if (sub === 0) return left < 12 ? undefined : { length: 12, kind: bytes.readUInt16BE(at + 2) !== 0 ? "press" : "none" };
      if (sub === 1) {
        if (left < 4) return undefined;
        const operation = bytes.readUInt16BE(at + 2);
        if (operation === 0 || operation === 1) return { length: 4, kind: "none" };
        if (operation === 2) return left < 10 ? undefined : { length: 10, kind: "none" };
      }
      return "lost";
    }
    default:
      return "lost";
  }
}

/** Whether the whole SetEncodings message of `length` bytes at `at` lists {@link EXTENDED_MOUSE_BUTTONS}. */
function listsExtendedPointer(bytes: Buffer, at: number, length: number): boolean {
  for (let offset = at + 4; offset + 4 <= at + length; offset += 4) if (bytes.readInt32BE(offset) === EXTENDED_MOUSE_BUTTONS) return true;
  return false;
}

/** The whole length a variable-length message at `at` declares, once its header has arrived; `undefined` for any other. */
function declaredLength(bytes: Buffer, at: number, left: number): number | undefined {
  const type = bytes[at]!;
  if (type === 2 && left >= 4) return 4 + 4 * bytes.readUInt16BE(at + 2);
  if (type === 6 && left >= 8) return 8 + Math.abs(bytes.readInt32BE(at + 4));
  return undefined;
}
