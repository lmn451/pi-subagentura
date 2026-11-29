import { describe, expect, it } from "vitest";
import { parseJsonRecord, parseJsonValue } from "../src/json-input";
import { parseWorkflowOutput } from "../src/workflow-core";
describe("JSON boundaries", () => {
  it.each(["null", "[]", "42", '"text"'])(
    "rejects %s where an object is required",
    (raw) => expect(parseJsonRecord(raw)).toBeUndefined(),
  );
  it("retains syntax errors and arbitrary valid JSON", () => {
    expect(() => parseJsonValue("{")).toThrow(SyntaxError);
    expect(parseJsonRecord('{"field":false}')).toEqual({ field: false });
  });
  it("distinguishes a valid workflow null from invalid output", () => {
    expect(parseWorkflowOutput("null")).toEqual({ raw: "null", value: null });
    expect(parseWorkflowOutput("not JSON")).toBeNull();
  });
});
