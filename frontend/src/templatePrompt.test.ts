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

// The backend's `sections_from_prompt` decides what a section is; the editor must see the same ones.
it.each([
  ["## A\na\n\n\t## B\nb", [["A", "a"], ["B", "b"]]],
  ["## A\na\n\n##\nB\nb", [["A", "a"], ["B", "b"]]],
  ["## A\r\na\r\n## B\r\nb", [["A", "a"], ["B", "b"]]],
])("finds the sections the backend finds in %j", (prompt, expected) => {
  expect(parsePrompt(prompt).sections.map((s) => [s.title, s.instruction])).toEqual(expected);
});

it("keeps the indentation of an instruction's first line", () => {
  const prompt = "## A\n\n    # code\nz  \n\n";
  expect(parsePrompt(prompt).sections).toHaveLength(1);
  expect(buildPrompt(parsePrompt(prompt))).toBe("## A\n    # code\nz");
});
