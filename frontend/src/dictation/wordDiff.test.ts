import { expect, it } from "vitest";

import { wordDiff } from "./wordDiff";

it("marks deleted and inserted words and keeps the rest", () => {
  expect(wordDiff("um I think I think we go", "I think we should go")).toEqual([
    { kind: "del", text: "um " },
    { kind: "same", text: "I think " },
    { kind: "del", text: "I think " },
    { kind: "same", text: "we " },
    { kind: "ins", text: "should " },
    { kind: "same", text: "go" },
  ]);
});

it("ignores whitespace-only differences and handles empty input", () => {
  expect(wordDiff("a  b", "a b")).toEqual([{ kind: "same", text: "a b" }]);
  expect(wordDiff("", "hi")).toEqual([{ kind: "ins", text: "hi" }]);
  expect(wordDiff("hi", "")).toEqual([{ kind: "del", text: "hi" }]);
});
