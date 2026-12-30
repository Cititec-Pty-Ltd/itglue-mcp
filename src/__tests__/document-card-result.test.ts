import { describe, it, expect } from "vitest";
import { documentCardFromResult } from "../utils/document-card-result.js";

const card = { id: "7", name: "Test", sections: [] };
const text = (value: string) => [{ type: "text", text: value }];

describe("documentCardFromResult", () => {
  it("reads the card from structuredContent when the text is prose", () => {
    const result = { content: text('Retrieved document "Test".'), structuredContent: { id: "7", _card: card } };
    expect(documentCardFromResult(result)).toEqual(card);
  });

  it("still reads JSON text that carries the card", () => {
    expect(documentCardFromResult({ content: text(JSON.stringify({ _card: card })) })).toEqual(card);
  });

  it.each([
    ["an error", { isError: true, content: text('{"error":"not found"}') }],
    ["a record without a card", { content: text("prose"), structuredContent: { id: "7" } }],
    ["a card without a name", { structuredContent: { _card: { id: "7" } } }],
    ["no content", {}],
    ["nothing", undefined],
  ])("returns null for %s", (_name, result) => {
    expect(documentCardFromResult(result)).toBeNull();
  });
});
