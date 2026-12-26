import { describe, expect, it } from "vitest";
import { isKeyNotAddress, isPastedBehindAddress, mayBeKey } from "./open-field.js";

describe("mayBeKey", () => {
  it.each([
    "sk-",
    "gsk_a",
    "AIza",
    "Bearer abc",
    "0a1b2c3d4e5f60718293a4b5c6d7e8f9.Xy7Kp2Lm9Qr4",
    "made-up sk-ant-api03-FAKEfakeFAKEfakeFAKEfake",
    "sk-proj-abcdefghijklmnop1234567890",
    ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join(""),
    "aB3dE5gH7jK9mN1pQ3rS5tU7vW9xY1zA3bC5",
  ])("takes %s for one", (text) => {
    expect(mayBeKey(text)).toBe(true);
  });
  it.each([
    "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    "accounts/fireworks/models/kimi-k2p6-turbo",
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
    "Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8",
    "https://api.example.com/v1",
    "http://127.0.0.1:18317/v1",
    "https://abcdef0123456789.eu-west-1.aws.endpoints.example.cloud/v1",
    "claude-haiku-4-5-20251001",
    "https://my-shop-ab12cd.openai.azure.com/openai/v1",
  ])("takes %s for none", (text) => {
    expect(mayBeKey(text)).toBe(false);
  });
});

describe("isKeyNotAddress", () => {
  it.each([
    "sk-",
    "sk-ant-api03-FAKEfakeFAKEfakeFAKEfake",
    "0a1b2c3d4e5f60718293a4b5c6d7e8f9.Xy7Kp2Lm9Qr4",
    "aB3dE5gH7jK9mN1pQ3rS5tU7vW9xY1zA",
  ])("%s", (typed) => {
    expect(isKeyNotAddress(typed)).toBe(true);
  });
  it.each([
    "h",
    "https://",
    "https://gateway.ai.cloudflare.com/v1/0123456789abcdef0123456789abcdef/shop/openai",
    "127.0.0.1:18317/v1",
    "https://my-shop-ab12cd.openai.azure.com/openai/v1",
    "skunk.example.com/v1",
  ])("%s is an address", (typed) => {
    expect(isKeyNotAddress(typed)).toBe(false);
  });
});

describe("isPastedBehindAddress", () => {
  it.each([
    ["http://127.0.0.1:18317/v1", ["sk-ant", "made", "up", "0001"].join("-")],
    ["127.0.0.1:9100", "MadeUp7Q2w9E4r"],
    ["https://api.example.com/v1", "0a1b2c3d4e5f60718293a4b5c6d7e8f9"],
  ])("%s, then a key", (address, text) => {
    expect(isPastedBehindAddress(address, text)).toBe(true);
  });
  it.each([
    ["", "api.example.com"],
    ["https://", "example"],
    ["gateway", "example"],
    ["https://api.exam", "ple.com/v1"],
    ["https://api.example.com", "/v1"],
    ["https://api.example.com/", "openai"],
    ["127.0.0.1", ":18317/v1"],
    ["https://gateway.ai.cloudflare.com/v1/", "0123456789abcdef/shop/openai"],
  ])("%s, then %s goes on with it", (address, text) => {
    expect(isPastedBehindAddress(address, text)).toBe(false);
  });
});
