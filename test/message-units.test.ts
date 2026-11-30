import { coreFixture } from "./fixtures/core-alert";
import { describe, expect, it, vi } from "vitest";
import { formatAlertCondition } from "../src/alerts/message-units";
import { AlertDatabase } from "../src/storage/db";
import { DeliveryScheduler } from "../src/delivery/scheduler";
import { NtfyTransport } from "../src/transports/ntfy";
import { DiscordTransport } from "../src/transports/discord";
import { TelegramTransport } from "../src/transports/telegram";
import { PushoverTransport } from "../src/transports/pushover";
import { PagerDutyTransport } from "../src/transports/pagerduty";
import { renderSpeechText, WyomingTransport } from "../src/transports/wyoming";
import {
  renderAlert,
  NotificationTransport,
} from "../src/transports/transport";

describe("outgoing message units", () => {
  it("formats only structured conditions and honors display units", () => {
    const sample = {
      condition: { lower: 279.15, upper: 293.15 },
      units: "K",
      value: 285.15,
    };
    expect(formatAlertCondition(sample)).toBe(
      "Condition: 6–20 °C · Reading: 12 °C",
    );
    expect(
      formatAlertCondition(sample, {
        displayUnits: {
          formula: "(value - 273.15) * 9 / 5 + 32",
          symbol: "°F",
        },
      }),
    ).toBe("Condition: 42.8–68 °F · Reading: 53.6 °F");
    expect(
      formatAlertCondition(sample, {
        displayUnits: { formula: "bad()", symbol: "°F" },
      }),
    ).toBe("Condition: 279.15–293.15 K · Reading: 285.15 K");
    expect(formatAlertCondition({ units: "K", value: 285.15 })).toBeUndefined();
    expect(
      formatAlertCondition({
        generatedZone: { name: "Old name", lower: 279.15, upper: 293.15 },
        units: "K",
      }),
    ).toBe("Condition: 6–20 °C");
    expect(
      formatAlertCondition(
        { condition: { upper: 10 }, units: "m", value: 0 },
        { displayUnits: { formula: "value * 3.28084", symbol: "ft" } },
      ),
    ).toBe("Condition: ≤ 32.808 ft · Reading: 0 ft");
  });

  it.each([
    { rule: false, message: "273.15 < value < 373.15" },
    {
      rule: false,
      message: "273.15 < value < 373.15",
      messageType: "default" as const,
    },
    {
      rule: false,
      message: "Fridge between 273.15 and 373.15",
      messageType: "default" as const,
    },
    {
      rule: false,
      message: "Fridge between 273.15 and 373.15",
      messageType: "default" as const,
      template: "Notice: {severity}",
    },
    {
      rule: false,
      message: "Check door 2; sensor 283.15 K",
      messageType: "custom" as const,
      template: "Notice: {severity}",
    },
    {
      rule: false,
      message: "Check door 2; sensor 283.15 K",
      messageType: "custom" as const,
      template: "Notice: {message}",
    },
    {
      rule: false,
      message: "Fridge between 273.15 and 373.15",
      messageType: "default" as const,
      template: "Notice: {severity}",
      speechTemplate: "{message}",
    },
    {
      rule: false,
      message: "Fridge between 273.15 and 373.15",
      messageType: "default" as const,
      template: "{message}",
      speechTemplate: "Notice: {severity}",
    },
    // Custom text can look exactly like a generated sentence.
    {
      rule: false,
      message: "Fridge between 273.15 and 373.15",
      messageType: "custom" as const,
    },
    {
      rule: false,
      message: "environment.refrigerator.temperature between 273.15 and 373.15",
    },
    {
      rule: false,
      message:
        "Fridge is warm—check door 2. Difference 5 K; sensor 283.15 K; {value}",
    },
    {
      rule: false,
      message: "Depth 10 m; difference 5 K",
      withCondition: false,
    },
    { rule: true, message: "Difference 5 K; coolant 95 °C; roll 0.4 rad" },
  ])(
    "renders rule=$rule type=$messageType template=$template speech=$speechTemplate for every transport",
    async ({
      rule,
      message,
      withCondition = !rule,
      messageType,
      template,
      speechTemplate = template,
    }) => {
      const includesMessage =
        !template?.trim() || template.includes("{message}");
      const speechIncludesMessage =
        !speechTemplate?.trim() || speechTemplate.includes("{message}");
      const database = new AlertDatabase();
      const bodies: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, options) => {
          bodies.push(String(options.body));
          return new Response('{"ok":true,"status":1}', { status: 200 });
        }),
      );
      const announce = vi.fn(async () => ({
        id: "announcement",
        state: "played",
        targets: {},
      }));
      const transports = new Map<string, NotificationTransport>([
        [
          "ntfy",
          new NtfyTransport({
            server: "https://example.invalid",
            topic: "test",
          }),
        ],
        ["discord", new DiscordTransport("https://example.invalid")],
        [
          "telegram",
          new TelegramTransport({ botToken: "test", chatId: "test" }),
        ],
        [
          "pushover",
          new PushoverTransport({ applicationToken: "test", userKey: "test" }),
        ],
        ["pagerduty", new PagerDutyTransport("test")],
        [
          "wyoming",
          new WyomingTransport({ api: () => ({ version: 1, announce }) }),
        ],
      ]);
      const now = new Date("2026-01-01T00:00:00Z");
      const coreAlert = rule
        ? coreFixture({
            $source: "signalk-alert-rules",
            message,
            raisedAt: now.toISOString(),
            stateChangedAt: now.toISOString(),
            references: ["environment.refrigerator.temperature"],
          })
        : undefined;
      try {
        const alert = database.ingest(
          {
            sourceKey: "notifications.environment.refrigerator.temperature",
            path: "notifications.environment.refrigerator.temperature",
            state: "active",
            severity: "alarm",
            message,
            coreAlert,
            messageSample: {
              message,
              condition: !withCondition
                ? undefined
                : {
                    path: "environment.refrigerator.temperature",
                    messageType,
                    state: "alarm",
                    lower: 273.15,
                    upper: 373.15,
                  },
              value: 283.15,
              units: "K",
              capturedAt: now.toISOString(),
            },
            sourcePayload: coreAlert ?? { method: ["sound"], message },
          },
          [...transports.keys()],
          now,
          {
            soundEnabled: false,
            speechEnabled: true,
            speechTemplate,
          },
        )!;
        if (messageType === "default") {
          const condition = "Condition: 0–100 °C · Reading: 10 °C";
          for (const template of [
            undefined,
            "",
            "   ",
            "Notice: {message}",
            "Notice: {name}",
            "Fixed notice",
            "{location}",
          ]) {
            const body = renderAlert(alert, template, "Fridge", condition).body;
            const speech = renderSpeechText(
              { ...alert, speechTemplate: template },
              "Fridge",
              "notify",
              condition,
            );
            for (const rendered of [body, speech]) {
              expect(rendered).not.toContain(message);
              if (!template?.trim() || template.includes("{message}")) {
                expect(rendered.split(condition)).toHaveLength(2);
              } else {
                expect(rendered).toBe(
                  template
                    .replace("{name}", "Fridge")
                    .replace("{location}", ""),
                );
              }
            }
          }
          expect(renderSpeechText(alert, "Fridge", "resolve", condition)).toBe(
            "Cleared. Fridge.",
          );
        }
        database.ingest(
          {
            sourceKey: alert.sourceKey,
            path: alert.path,
            state: "active",
            severity: "alarm",
            message: alert.message,
            coreAlert,
            messageSample: { ...alert.messageSample!, value: 293.15 },
            sourcePayload: alert.sourcePayload,
          },
          [...transports.keys()],
          new Date(now.getTime() + 1000),
        );
        const unitMetadata = vi.fn(() => ({ units: "K" }));
        const scheduler = new DeliveryScheduler(
          database,
          transports,
          undefined,
          {
            unitMetadata,
            messageTemplates: template
              ? new Map([...transports.keys()].map((id) => [id, template]))
              : undefined,
          },
        );
        await scheduler.runOnce(now);
        expect(bodies).toHaveLength(5);
        for (const body of bodies) {
          if (messageType === "default" || !includesMessage)
            expect(body).not.toContain(message);
          else expect(body).toContain(message);
          if (withCondition && includesMessage)
            expect(body).toContain("Condition: 0–100 °C · Reading: 10 °C");
          else expect(body).not.toContain("Condition:");
          if (!includesMessage) expect(body).toContain("Notice: alarm");
        }
        if (!speechIncludesMessage)
          expect(JSON.stringify(announce.mock.calls)).toContain(
            "Notice: alarm",
          );
        if (messageType === "default" || !speechIncludesMessage)
          expect(JSON.stringify(announce.mock.calls)).not.toContain(message);
        else expect(JSON.stringify(announce.mock.calls)).toContain(message);
        if (withCondition && speechIncludesMessage)
          expect(JSON.stringify(announce.mock.calls)).toContain(
            "Condition: 0–100 °C · Reading: 10 °C",
          );
        if (!withCondition || !speechIncludesMessage)
          expect(JSON.stringify(announce.mock.calls)).not.toContain(
            "Condition:",
          );
        if (rule) expect(unitMetadata).not.toHaveBeenCalled();
        expect(database.getAlert(alert.id).message).toBe(message);
        expect(
          database.listDeliveries().every((item) => item.state === "delivered"),
        ).toBe(true);
        expect(database.listDeliveries()[0].alertSnapshot?.message).toBe(
          message,
        );
      } finally {
        database.close();
        vi.unstubAllGlobals();
      }
    },
  );
});
