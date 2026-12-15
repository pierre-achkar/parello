import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { Job } from "../types";
import { useJobs } from "./useJobs";

vi.mock("../api", () => ({ api: { listJobs: vi.fn() } }));

function job(title: string): Job {
  return { id: "live", title, origin: "live" } as Job;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function Harness({ onRefresh }: { onRefresh: (jobs: Job[]) => void }) {
  const { jobs, refresh, loading, error } = useJobs();
  return (
    <>
      <button onClick={() => { void refresh().then(onRefresh); }}>Refresh</button>
      <div>{jobs[0]?.title}</div>
      {loading && <div role="status">Loading meetings</div>}
      {error && <div role="alert">{error}</div>}
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("runs and returns a fresh request when refresh is called during polling", async () => {
  const initial = deferred<Job[]>();
  const fresh = deferred<Job[]>();
  const onRefresh = vi.fn();
  vi.mocked(api.listJobs)
    .mockReturnValueOnce(initial.promise)
    .mockReturnValueOnce(fresh.promise);
  render(<Harness onRefresh={onRefresh} />);

  await waitFor(() => expect(api.listJobs).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(api.listJobs).toHaveBeenCalledTimes(1);

  await act(async () => { initial.resolve([job("First title")]); });
  await waitFor(() => expect(api.listJobs).toHaveBeenCalledTimes(2));
  await act(async () => { fresh.resolve([job("Second title")]); });

  expect(await screen.findByText("Second title")).toBeTruthy();
  await waitFor(() => expect(onRefresh).toHaveBeenCalledWith([job("Second title")]));
});

it("keeps the initial loading state until the first job list resolves", async () => {
  const initial = deferred<Job[]>();
  vi.mocked(api.listJobs).mockReturnValue(initial.promise);
  render(<Harness onRefresh={vi.fn()} />);

  expect(screen.getByRole("status").textContent).toBe("Loading meetings");
  await act(async () => { initial.resolve([]); });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

it("reports a job-list error and clears it after retry succeeds", async () => {
  const onRefresh = vi.fn();
  vi.mocked(api.listJobs)
    .mockRejectedValueOnce(new Error("Local meeting history is unavailable."))
    .mockResolvedValueOnce([job("Recovered list")]);
  render(<Harness onRefresh={onRefresh} />);

  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Local meeting history is unavailable.");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

  expect(await screen.findByText("Recovered list")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
