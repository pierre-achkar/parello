import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { useRoute } from "./useRoute";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/?view=home");
});

it("opens Home by default", () => {
  window.history.replaceState(null, "", "/");
  const { result } = renderHook(() => useRoute());

  expect(result.current.route).toEqual({ view: "home", job: null });
});

it.each(["transcribe", "history"])("routes the legacy %s link to Meetings", (legacyView) => {
  window.history.replaceState(null, "", `/?view=${legacyView}`);
  const { result } = renderHook(() => useRoute());

  expect(result.current.route).toEqual({ view: "meetings", job: null });

  act(() => result.current.setView("meetings"));
  expect(window.location.search).toBe("?view=meetings");
});

it("opens settings over the current reader and returns to its preserved deep link", () => {
  window.history.replaceState(null, "", "/?view=reader&job=meeting-42");
  const { result } = renderHook(() => useRoute());

  act(() => result.current.setView("settings"));

  expect(result.current.settingsBackground).toEqual({ view: "reader", job: "meeting-42" });
  expect(window.location.search).toBe("?view=settings");

  act(() => result.current.closeSettings());

  expect(result.current.route).toEqual({ view: "reader", job: "meeting-42" });
  expect(window.location.search).toBe("?view=reader&job=meeting-42");
});

it("restores settings over its original page when browser history returns from a settings subview", () => {
  window.history.replaceState(null, "", "/?view=reader&job=meeting-42");
  const { result } = renderHook(() => useRoute());

  act(() => result.current.setView("settings"));
  const settingsState = window.history.state;
  act(() => result.current.setView("dictionary"));

  window.history.replaceState(settingsState, "", "/?view=settings");
  act(() => window.dispatchEvent(new PopStateEvent("popstate", { state: settingsState })));

  expect(result.current.settingsBackground).toEqual({ view: "reader", job: "meeting-42" });
  act(() => result.current.closeSettings());
  expect(result.current.route).toEqual({ view: "reader", job: "meeting-42" });
});

it("supports direct links and navigation to Snippets", () => {
  window.history.replaceState(null, "", "/?view=snippets");
  const { result } = renderHook(() => useRoute());

  expect(result.current.route).toEqual({ view: "snippets", job: null });

  act(() => result.current.setView("dictionary"));
  act(() => result.current.setView("snippets"));

  expect(result.current.route).toEqual({ view: "snippets", job: null });
  expect(window.location.search).toBe("?view=snippets");
});
