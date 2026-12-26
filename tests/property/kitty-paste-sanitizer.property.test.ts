import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sanitizeKittyPasteText } from "../../src/multiplexer-kitty";
import { propertyParameters } from "./property-options";

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;
const controlHeavyText = fc.oneof(
  fc.string({ maxLength: 500 }),
  fc
    .array(
      fc.oneof(
        fc.integer({ min: 0, max: 0x9f }),
        fc.constantFrom(0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e),
      ),
      { maxLength: 500 },
    )
    .map((codes) => String.fromCharCode(...codes)),
);

describe("kitty paste sanitizer properties", () => {
  it("removes every control that could end a bracketed paste early", () => {
    fc.assert(
      fc.property(controlHeavyText, (text) => {
        const sanitized = sanitizeKittyPasteText(text);
        expect(sanitized).not.toMatch(CONTROL);
        expect(sanitized).not.toContain("\u001b[201~");
        expect(sanitizeKittyPasteText(sanitized)).toBe(sanitized);
      }),
      propertyParameters(),
    );
  });

  it("keeps newlines, tabs, and printable text in their original order", () => {
    fc.assert(
      fc.property(controlHeavyText, (text) => {
        const expected = [...text]
          .filter((character) => !CONTROL.test(character))
          .join("");
        expect(sanitizeKittyPasteText(text)).toBe(expected);
      }),
      propertyParameters(),
    );
  });
});
