import { describe, expect, it } from "vitest";
import { ServerAPI } from "@signalk/server-api";
import { captureMessageSample } from "../src/signalk/message-sample";

const path = "notifications.environment.depth.belowKeel";
const entry = {
  path,
  value: { state: "alarm", message: "Custom 5 K; door 2" },
};
const appFor = (value: unknown, zones: unknown, timedOut = false) =>
  ({
    getSelfPath: () => ({
      value,
      state: { timedOut },
      meta: { units: "m", zones },
    }),
  }) as unknown as ServerAPI;

describe("structured condition receipt", () => {
  it("captures zero without changing source text or depending on a display name", () => {
    const sample = captureMessageSample(
      appFor(0, [{ upper: 2, state: "alarm" }]),
      entry,
    );
    expect(sample).toMatchObject({
      message: entry.value.message,
      value: 0,
      units: "m",
      condition: {
        path: "environment.depth.belowKeel",
        state: "alarm",
        upper: 2,
      },
    });
    expect(entry.value.message).toBe("Custom 5 K; door 2");
  });
  it.each([
    { configured: undefined, expected: "default" },
    { configured: "", expected: "default" },
    { configured: "Custom 5 K; door 2", expected: "custom" },
    { configured: "   ", expected: "custom" },
    { configured: "environment.depth.belowKeel below 2", expected: "custom" },
  ])(
    "classifies native messages from zone metadata: $expected ($configured)",
    ({ configured, expected }) => {
      const app = appFor(1, [
        { upper: 2, state: "alarm", message: configured },
      ]);
      const native = { ...entry, source: "self.notificationhandler" };
      const sample = captureMessageSample(app, native);
      expect(sample?.condition?.messageType).toBe(expected);
      expect(sample?.message).toBe(entry.value.message);
      // Another publisher can send custom text on a path with native zones.
      expect(
        captureMessageSample(app, { ...entry, source: "another.plugin" })
          ?.condition?.messageType,
      ).toBeUndefined();
      expect(
        captureMessageSample(app, entry)?.condition?.messageType,
      ).toBeUndefined();
    },
  );
  it("does not guess absent, invalid, stale or mismatched conditions", () => {
    const zones = [{ lower: 0, upper: 2, state: "alarm" }];
    for (const value of [undefined, null, "1", NaN, Infinity, -1, 3])
      expect(captureMessageSample(appFor(value, zones), entry)).toBeUndefined();
    expect(captureMessageSample(appFor(1, zones, true), entry)).toBeUndefined();
    for (const malformed of [
      undefined,
      [],
      [null],
      [{ upper: NaN, state: "alarm" }],
      [{ lower: 2, upper: 1, state: "alarm" }],
      [{ upper: 2 }],
    ])
      expect(captureMessageSample(appFor(1, malformed), entry)).toBeUndefined();
    expect(
      captureMessageSample(appFor(1, [{ upper: 2, state: "warn" }]), entry),
    ).toBeUndefined();
    expect(
      captureMessageSample(appFor(1, zones), { ...entry, kind: "core" }),
    ).toBeUndefined();
    expect(
      captureMessageSample(appFor(1, zones), { ...entry, value: null }),
    ).toBeUndefined();
    expect(
      captureMessageSample(
        {
          getSelfPath: () => {
            throw Error("missing");
          },
        } as unknown as ServerAPI,
        entry,
      ),
    ).toBeUndefined();
  });
  it("uses server zone order and boundary rules, not the first matching severity", () => {
    const zones = [
      { lower: 0, upper: 10, state: "warn" },
      { lower: 10, upper: 10, state: "alarm" },
      { lower: 0, upper: 20, state: "alarm" },
    ];
    expect(captureMessageSample(appFor(5, zones), entry)).toBeUndefined();
    expect(captureMessageSample(appFor(10, zones), entry)?.condition).toEqual({
      path: "environment.depth.belowKeel",
      state: "alarm",
      lower: 10,
      upper: 10,
    });
    expect(
      captureMessageSample(appFor(20, zones), entry)?.condition?.upper,
    ).toBe(20);
  });
});
