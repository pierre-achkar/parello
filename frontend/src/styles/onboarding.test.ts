// @vitest-environment jsdom
// @ts-expect-error no Node types in this project
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Vitest blanks CSS imports, so read the file.
const css = readFileSync("src/styles/onboarding.css", "utf8");

it("leaves the transcript's playing line in the page", () => {
  document.head.innerHTML = `<style>${css}</style>`;
  document.body.innerHTML = '<div class="on"></div><span class="ln on"></span>';
  const [onboarding, line] = document.body.children;

  expect(getComputedStyle(onboarding).position).toBe("fixed");
  expect(getComputedStyle(line).position).not.toBe("fixed");
  expect(getComputedStyle(line).zIndex).not.toBe("2");
});
