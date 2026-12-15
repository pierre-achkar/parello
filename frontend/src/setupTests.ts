import { beforeEach } from "vitest";

// The app only runs inside the Mac app's web view, which always provides this bridge.
// Tests that need to script native calls install their own fake over it.
beforeEach(() => {
  Object.defineProperty(window, "webkit", {
    configurable: true,
    writable: true,
    value: { messageHandlers: { parello: { postMessage: () => Promise.resolve(undefined) } } },
  });
});
