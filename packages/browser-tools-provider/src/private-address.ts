/**
 * Which resolved addresses the browser egress proxy refuses when `refusePrivateAddresses` is on: every address that
 * is not a public unicast destination. The rule judges the ADDRESS a name resolved to, not the name, so a public
 * name that re-resolves to a private address (DNS rebinding) is refused like the private address itself.
 *
 * Refused: this-network and unspecified, private (10/8, 172.16/12, 192.168/16), CGNAT (100.64/10), loopback,
 * link-local (169.254/16, fe80::/10, which holds the cloud metadata address), IETF protocol assignments, benchmarking,
 * multicast, reserved and broadcast, unique-local (fc00::/7, which holds fd00:ec2::254), site-local, IPv6 multicast,
 * Teredo, the discard prefix, 168.63.129.16 (a cloud platform address outside every private range), and the IPv6 forms that carry an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64
 * `64:ff9b::/96` and 6to4 `2002::/16`) whose embedded IPv4 address is itself refused.
 */
import { isIP } from "node:net";

const V4_REFUSED: ReadonlyArray<readonly [number, number, number]> = [
  // [first octet, second octet min, second octet max]
  [0, 0, 255],
  [10, 0, 255],
  [100, 64, 127],
  [127, 0, 255],
  [169, 254, 254],
  [172, 16, 31],
  [192, 168, 168],
  [198, 18, 19]
];

/** True when the IPv4 address (four octets) is not a public unicast address. */
function privateV4(octets: readonly number[]): boolean {
  const [a, b, c, d] = octets as [number, number, number, number];
  for (const [first, low, high] of V4_REFUSED) {
    if (a === first && b >= low && b <= high) return true;
  }
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24, IETF protocol assignments
  if (a === 168 && b === 63 && c === 129 && d === 16) return true; // Azure's platform address, a public-looking one
  return a >= 224; // multicast, reserved, broadcast
}

/** The 16 bytes of an IPv6 address as `isIP` accepts it (zone id and an IPv4 tail included), or undefined. */
function ipv6Bytes(address: string): Uint8Array | undefined {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(text);
  if (dotted !== null) {
    const [, head, a, b, c, d] = dotted;
    text = `${head}${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 1 || halves[1] === "" ? [] : halves[1]!.split(":");
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...left, ...Array<string>(halves.length === 1 ? 0 : missing).fill("0"), ...right];
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const value = Number.parseInt(groups[index]!, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function privateV6(bytes: Uint8Array): boolean {
  const zeros = (from: number, to: number): boolean => bytes.subarray(from, to).every((value) => value === 0);
  const tail = [bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!];
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return privateV4(tail); // ::ffff:0:0/96, IPv4-mapped
  if (zeros(0, 12)) return true; // ::/96: unspecified, loopback and IPv4-compatible forms
  const first = bytes[0]!;
  const second = bytes[1]!;
  if (first === 0 && second === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    // 64:ff9b::/96 translates to the embedded IPv4 address; 64:ff9b:1::/48 is local-use translation.
    return bytes[4] === 0 && bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0 && zeros(8, 12) ? privateV4(tail) : true;
  }
  if (first === 0x20 && second === 0x02) return privateV4([bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!]); // 6to4
  if (first === 0x20 && second === 0x01 && bytes[2] === 0 && bytes[3] === 0) return true; // 2001::/32, Teredo
  if (first === 0x01 && second === 0x00 && zeros(2, 8)) return true; // 100::/64, discard-only
  if ((first & 0xfe) === 0xfc) return true; // fc00::/7, unique local
  if (first === 0xfe && (second & 0xc0) === 0x80) return true; // fe80::/10, link local
  if (first === 0xfe && (second & 0xc0) === 0xc0) return true; // fec0::/10, site local
  return first === 0xff; // ff00::/8, multicast
}

/**
 * True when `address` is an IP literal that is not a public unicast address. Anything that is not an IP literal is
 * refused: a caller passes resolved addresses, so a name here is an error, and the rule fails closed.
 */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address.includes("%") ? address.slice(0, address.indexOf("%")) : address);
  if (family === 4) return privateV4(address.split(".").map(Number));
  if (family === 6) {
    const bytes = ipv6Bytes(address);
    return bytes === undefined || privateV6(bytes);
  }
  return true;
}

/**
 * A canonical text form of an IP literal for comparing two addresses: dotted decimal for IPv4 (an IPv4-mapped IPv6
 * address maps to its IPv4 form), eight lower-case hex groups for IPv6, no zone. Undefined for a non-literal.
 */
export function canonicalAddress(address: string): string | undefined {
  const bare = address.includes("%") ? address.slice(0, address.indexOf("%")) : address;
  const family = isIP(bare);
  if (family === 4) return bare.split(".").map((part) => String(Number(part))).join(".");
  if (family !== 6) return undefined;
  const bytes = ipv6Bytes(bare);
  if (bytes === undefined) return undefined;
  if (bytes.subarray(0, 10).every((value) => value === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) groups.push(((bytes[index]! << 8) | bytes[index + 1]!).toString(16));
  return groups.join(":");
}

/** The IPv4 address a NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`) literal carries, as dotted decimal; empty for any other address. */
export function embeddedIPv4(address: string): string[] {
  const bare = address.includes("%") ? address.slice(0, address.indexOf("%")) : address;
  if (isIP(bare) !== 6) return [];
  const bytes = ipv6Bytes(bare);
  if (bytes === undefined) return [];
  const zeros = (from: number, to: number): boolean => bytes.subarray(from, to).every((value) => value === 0);
  if (bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zeros(4, 12)) {
    return [`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`];
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return [`${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`];
  return [];
}

/** One CIDR range an operator asked deny mode to refuse: the address family, the 4 or 16 network bytes and the prefix length. */
export interface AddressRange {
  readonly family: 4 | 6;
  readonly bytes: Uint8Array;
  readonly prefix: number;
}

/** The thrown text for a range that is not an IPv4 or IPv6 CIDR; fixed, so it does not echo the entry. */
export const INVALID_ADDRESS_RANGE_MESSAGE = "refuseAddressRanges entries must be IPv4 or IPv6 CIDR ranges such as 203.0.113.0/24 or 2001:db8::/32.";

/** Parses `address/prefix`. Throws {@link INVALID_ADDRESS_RANGE_MESSAGE} for anything else; bits after the prefix are ignored. */
export function parseAddressRange(entry: unknown): AddressRange {
  const invalid = (): never => { throw new Error(INVALID_ADDRESS_RANGE_MESSAGE); };
  if (typeof entry !== "string") return invalid();
  const match = /^([^/\s]+)\/(\d{1,3})$/u.exec(entry);
  if (match === null) return invalid();
  const host = match[1]!;
  const prefix = Number(match[2]);
  const family = isIP(host);
  if (family === 4) {
    if (prefix > 32 || !/^\d+\.\d+\.\d+\.\d+$/u.test(host)) return invalid();
    return { family: 4, bytes: Uint8Array.from(host.split(".").map(Number)), prefix };
  }
  if (family === 6) {
    const bytes = host.includes("%") ? undefined : ipv6Bytes(host);
    if (bytes === undefined || prefix > 128) return invalid();
    return { family: 6, bytes, prefix };
  }
  return invalid();
}

function inRange(bytes: Uint8Array, range: AddressRange): boolean {
  let remaining = range.prefix;
  for (let index = 0; remaining > 0; index += 1, remaining -= 8) {
    const mask = remaining >= 8 ? 0xff : (0xff << (8 - remaining)) & 0xff;
    if (((bytes[index]! ^ range.bytes[index]!) & mask) !== 0) return false;
  }
  return true;
}

/**
 * True when `address` lies in one of `ranges`. An IPv4-mapped IPv6 address is judged as its IPv4 form, and the IPv4
 * address inside a NAT64 or 6to4 literal is judged too. A value that is not an IP literal counts as inside, so the
 * rule fails closed.
 */
export function addressInRanges(address: string, ranges: readonly AddressRange[]): boolean {
  if (ranges.length === 0) return false;
  const canonical = canonicalAddress(address);
  if (canonical === undefined) return true;
  const forms = [canonical, ...embeddedIPv4(address)];
  return forms.some((form) => {
    const bytes = isIP(form) === 4 ? Uint8Array.from(form.split(".").map(Number)) : ipv6Bytes(form);
    if (bytes === undefined) return true;
    // An IPv4 address is also tried as its IPv4-mapped IPv6 form, for a range written as ::ffff:a.b.c.d/N.
    const mapped = bytes.length === 4 ? Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...bytes]) : undefined;
    return ranges.some((range) => (range.family === 4 ? bytes.length === 4 && inRange(bytes, range) : inRange(mapped ?? bytes, range)));
  });
}
