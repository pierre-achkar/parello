import { expect, it } from "vitest";
import { buildPrompt, parsePrompt } from "./templatePrompt";

it("keeps the hidden instruction of every section through an edit", () => {
  const parts = parsePrompt("Be brief.\n\n## Done\nOne item per person.\n\n## Blockers\nWhat blocks each person.");
  parts.sections.reverse();
  parts.sections.push({ title: "Asks", instruction: "" }, { title: "  ", instruction: "" });
  expect(buildPrompt(parts)).toBe("Be brief.\n\n## Blockers\nWhat blocks each person.\n\n## Done\nOne item per person.\n\n## Asks");
});

it.each(["Write three sentences.", "## Summary\nShort.", "Notes\n\n## A\n\n## B\ntext\nmore text"])("round-trips %j", (prompt) => {
  expect(parsePrompt(buildPrompt(parsePrompt(prompt)))).toEqual(parsePrompt(prompt));
});
