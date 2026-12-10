import { describe, expect, it } from "vitest";
import { parseStudioChatSendRequest } from "./chat.js";
import { StudioProtocolError } from "./errors.js";

describe("chat images", () => {
  it("parseStudioChatSendRequest keeps a send's images and refuses a bad type, non-base64 data, more than 4 images, or more than 524288 bytes in total", () => {
    const image = { mediaType: "image/png", data: "A".repeat(8) };
    expect(parseStudioChatSendRequest({ message: "Look", images: [image] })).toEqual({ message: "Look", images: [image] });
    expect("images" in parseStudioChatSendRequest({ message: "Look" })).toBe(false);
    const refused = (images: unknown) => {
      try { parseStudioChatSendRequest({ message: "Look", images }); } catch (error) {
        expect(error).toBeInstanceOf(StudioProtocolError);
        expect((error as StudioProtocolError).code).toBe("invalid_request");
        return;
      }
      throw new Error(`accepted ${JSON.stringify(images).slice(0, 80)}`);
    };
    refused([{ mediaType: "image/svg+xml", data: "A".repeat(8) }]);
    refused([{ mediaType: "image/png", data: "not base64!" }]);
    refused([image, image, image, image, image]);
    refused([]);
    refused([{ mediaType: "image/png", data: "A".repeat(4 * Math.ceil(524_289 / 3)) }]);
  });
});
