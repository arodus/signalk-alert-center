import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const script = readFileSync("public/live-values.js", "utf8");

function reader() {
  const fetch = vi.fn();
  const LiveValues = runInNewContext(script + "\nAlertLiveValues", {
    AbortSignal,
    WebSocket: { OPEN: 1 },
    fetch,
  });
  const values = new LiveValues(vi.fn(), vi.fn());
  values.socket = { readyState: 1 };
  return {
    values,
    async read(path: string, body: unknown, status = 200) {
      fetch.mockResolvedValueOnce(Response.json(body, { status }));
      await values.read(path, 0);
    },
  };
}

it("distinguishes notification-only paths from expected missing values", async () => {
  const { read, values } = reader();
  const anchor = "navigation.anchor";
  const temperature = "environment.refrigerator.temperature";
  await read(anchor, { position: { value: { latitude: 1, longitude: 2 } } });
  expect(values.readingFor(anchor, false)).toBeUndefined();
  await read(anchor + ".catenary", { meta: {} });
  expect(values.readingFor(anchor + ".catenary", false)).toBeUndefined();
  await read(temperature, null, 404);
  expect(values.readingFor(temperature, false)).toBeUndefined();
  expect(values.readingFor(temperature, true)?.unavailable).toBe(true);
  await read(temperature, null, 503);
  expect(values.readingFor(temperature, true)).toBeUndefined();
});

it("remembers value-bearing paths and follows Signal K timeout and recovery", async () => {
  const { read, values } = reader();
  const path = "navigation.anchor.currentRadius";
  await read(path, { value: null });
  expect(values.readingFor(path, false)).toMatchObject({
    unavailable: true,
    timedOut: false,
  });
  await read(path, null, 404);
  expect(values.readingFor(path, false)?.unavailable).toBe(true);
  await read(path, {
    value: null,
    state: { timedOut: true, lastValue: { value: 15 } },
  });
  expect(values.readingFor(path, false)?.timedOut).toBe(true);
  await read(path, { value: 0 });
  expect(values.readingFor(path, false)).toMatchObject({
    value: 0,
    unavailable: false,
    timedOut: false,
  });
});
