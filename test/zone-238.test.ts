import { describe, expect, it } from "vitest";
import type { ServerAPI } from "@signalk/server-api";
import { formatAlertCondition } from "../public/units";
import { captureMessageSample } from "../src/signalk/message-sample";
import { AlertPolicyResolver, pathDefinitionId } from "../src/alerts/policy";
import { AlertDatabase } from "../src/storage/db";

describe("Signal K 2.38 generated zone messages", () => {
  const path = "environment.inside.refrigerator.temperature";
  const metadata = {
    units: "K",
    path,
    displayName: "Fridge",
    zones: [{ lower: 273.15, upper: 283.15, state: "alarm" }],
  };
  it.each([
    "environment.inside.refrigerator.temperature between 273.15 and 283.15",
    "Fridge between 273.15 and 283.15",
    "Door 2 open: difference 5 K, temperature 278.15 K. {value}",
  ])("captures a condition independently of message wording: %s", (message) => {
    const sample = captureMessageSample(
      {
        getSelfPath: () => ({
          value: 278.15,
          meta: { ...metadata, zones: [{ ...metadata.zones[0], message }] },
        }),
      } as unknown as ServerAPI,
      { path: `notifications.${path}`, value: { state: "alarm", message } },
    );
    expect(sample).toMatchObject({
      message,
      value: 278.15,
      units: "K",
      condition: { path, state: "alarm", lower: 273.15, upper: 283.15 },
    });
    expect(
      formatAlertCondition(sample, { displayName: "Changed", zones: [] }),
    ).toBe("Condition: 0–10 °C · Reading: 5 °C");
  });
  it.each([
    [{ upper: 273.15 }, 273.15, "Condition: ≤ 0 °C · Reading: 0 °C"],
    [{ lower: 273.15 }, 273.15, "Condition: ≥ 0 °C · Reading: 0 °C"],
    [
      { lower: 273.15, upper: 273.15 },
      273.15,
      "Condition: 0 °C · Reading: 0 °C",
    ],
    [{}, 273.15, "Condition: Any value °C · Reading: 0 °C"],
  ])("captures open and single-value zones", (zone, value, expected) => {
    const sample = captureMessageSample(
      {
        getSelfPath: () => ({
          value,
          meta: { units: "K", zones: [{ ...zone, state: "alarm" }] },
        }),
      } as unknown as ServerAPI,
      {
        path: `notifications.${path}`,
        value: { state: "alarm", message: "Keep this text" },
      },
    );
    expect(formatAlertCondition(sample)).toBe(expected);
  });
  it("removes deleted thresholds while preserving identity and policy", () => {
    const database = new AlertDatabase();
    try {
      const resolver = new AlertPolicyResolver(database, {});
      resolver.seedDefinitions([metadata]);
      const id = pathDefinitionId(`notifications.${path}`);
      database.setPolicy(id, { enabled: false });
      const occurrence = database.ingest(
        {
          sourceKey: `notifications.${path}`,
          path: `notifications.${path}`,
          state: "active",
          severity: "alarm",
          message: "Historical zone alert",
        },
        ["mock"],
        new Date(),
        { definitionId: id },
      )!;
      const original = database.getDefinition(id);
      resolver.seedDefinitions([]);
      expect(database.getDefinition(id)).toMatchObject({
        id,
        name: original.name,
        sourceType: "zone",
        metadata: { zones: [] },
      });
      expect(database.getPolicy(id)?.enabled).toBe(false);
      expect(database.getAlert(occurrence.id).message).toBe(
        "Historical zone alert",
      );
      expect(database.listDeliveries()).toHaveLength(1);
      resolver.seedDefinitions([metadata]);
      expect(database.getDefinition(id).metadata).toMatchObject({
        zones: metadata.zones,
      });
    } finally {
      database.close();
    }
  });
});
