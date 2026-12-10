// The address rule of the deny-mode egress proxy: one row per form an attacker's DNS answer can take.
import { describe, expect, it } from "vitest";

import { isPrivateAddress } from "./private-address.js";

const PRIVATE = [
  "0.0.0.0", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.255.255.254", "169.254.169.254",
  "169.254.0.1", "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "240.0.0.1",
  "255.255.255.255", "::", "::1", "fe80::1", "fe80::a9fe:a9fe%eth0", "febf::1", "fec0::1", "fc00::1", "fd00:ec2::254", "fdff::1",
  "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", "::ffff:0:0",
  "::127.0.0.1", "::a00:1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", "2002:7f00:1::", "2002:a9fe:a9fe::1",
  "2001:0:4136:e378:8000:63bf:3fff:fdd2", "100::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:ffff:7f00:0001"
];
const PUBLIC = [
  "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "169.253.0.1", "169.255.0.1",
  "192.0.1.1", "192.169.0.1", "198.17.0.1", "198.20.0.1", "203.0.113.10", "223.255.255.255", "2606:4700:4700::1111", "2001:4860:4860::8888",
  "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2a00:1450:4001::1"
];

describe("isPrivateAddress", () => {
  it.each(PRIVATE)("refuses %s", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });
  it.each(PUBLIC)("allows %s", (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
  it("refuses a value that is not an IP literal", () => {
    for (const value of ["", "localhost", "example.com", "0x7f.1", "127.1", "1.2.3", "::g", "1.2.3.4.5", "[::1]"]) {
      expect(isPrivateAddress(value)).toBe(true);
    }
  });
});
