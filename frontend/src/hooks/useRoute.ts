/** The router.
 *
 *  Deliberately not react-router: this is six views and one detail page, and
 *  the URL contract (`?view=history`, `?view=reader&job=<id>`) predates the
 *  React port -- keeping it means old links and the server's SPA fallback both
 *  still work, with no extra dependency.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export const VIEWS = [
  "home", "meetings", "dictation", "dictionary", "snippets", "transforms", "templates", "settings",
  "transcribe", "history",
] as const;
export type View = (typeof VIEWS)[number] | "reader";

export interface Route {
  view: View;
  job: string | null;
}

const DEFAULT_VIEW: View = "home";

function currentView(view: View): View {
  return view === "transcribe" || view === "history" ? "meetings" : view;
}

function readLocation(): Route {
  const params = new URLSearchParams(window.location.search);
  const requested = params.get("view");
  const job = params.get("job");
  if (requested === "reader" && job) return { view: "reader", job };
  if (requested === "templates") return { view: "templates", job };
  if (VIEWS.includes(requested as (typeof VIEWS)[number])) {
    return { view: currentView(requested as View), job: null };
  }
  return { view: DEFAULT_VIEW, job: null };
}

function toSearch({ view, job }: Route): string {
  const params = new URLSearchParams({ view });
  if ((view === "reader" || view === "templates") && job) params.set("job", job);
  return `?${params.toString()}`;
}

function routeFromState(state: unknown): Route | null {
  if (typeof state !== "object" || state === null || !("parelloSettingsBackground" in state)) return null;
  const candidate = (state as { parelloSettingsBackground?: unknown }).parelloSettingsBackground;
  if (typeof candidate !== "object" || candidate === null || !("view" in candidate)) return null;
  const view = (candidate as { view?: unknown }).view;
  const job = (candidate as { job?: unknown }).job;
  if (view === "reader" && typeof job === "string") return { view, job };
  if (VIEWS.includes(view as (typeof VIEWS)[number]) && view !== "settings") {
    return { view: currentView(view as View), job: null };
  }
  return null;
}

export function useRoute() {
  const [route, setRoute] = useState<Route>(readLocation);
  const initialRoute: Route = route.view === "settings" ? { view: DEFAULT_VIEW, job: null } : route;
  const routeRef = useRef(route);
  const settingsBackgroundRef = useRef<Route>(initialRoute);

  // Back/forward should move between views, not leave the app.
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const next = readLocation();
      if (next.view === "settings") {
        settingsBackgroundRef.current = routeFromState(event.state)
          ?? (routeRef.current.view === "settings" ? settingsBackgroundRef.current : routeRef.current);
      } else {
        settingsBackgroundRef.current = next;
      }
      routeRef.current = next;
      setRoute(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((next: Route) => {
    next = { ...next, view: currentView(next.view) };
    if (next.view === "settings" && routeRef.current.view !== "settings") {
      settingsBackgroundRef.current = routeRef.current;
    } else if (next.view !== "settings" && routeRef.current.view !== "settings") {
      settingsBackgroundRef.current = next;
    }
    routeRef.current = next;
    setRoute(next);
    const state = next.view === "settings"
      ? { parelloSettingsBackground: settingsBackgroundRef.current }
      : null;
    window.history.pushState(state, "", toSearch(next));
  }, []);

  const setView = useCallback(
    (view: View) => navigate({ view, job: null }),
    [navigate],
  );
  const openJob = useCallback(
    (job: string) => navigate({ view: "reader", job }),
    [navigate],
  );
  /** The Templates screen, remembering the meeting whose Brief tab sent us there. */
  const openTemplates = useCallback(
    (job: string | null) => navigate({ view: "templates", job }),
    [navigate],
  );
  const closeSettings = useCallback(
    () => navigate(settingsBackgroundRef.current),
    [navigate],
  );

  return { route, settingsBackground: settingsBackgroundRef.current, setView, openJob, openTemplates, closeSettings };
}
