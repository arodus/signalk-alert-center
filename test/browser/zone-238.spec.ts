import { expect, test } from "@playwright/test";

test("keeps custom messages unchanged and displays structured conditions in the overview and retained history", async ({
  page,
  request,
}) => {
  const sensor = "environment.inside.zoneDisplay.temperature";
  const path = `notifications.${sensor}`;
  const fixture = "/plugins/signalk-test-fixture";
  const api = "/plugins/signalk-alert-center";
  const source = `fixture.zone-display.${test.info().project.name}`;
  const message =
    "Check door 2: difference 5 K; sensor 278.15 K. {value} <script>bad()</script>";
  await request.post(`${fixture}/reading`, {
    data: { path: sensor, value: 278.15 },
  });
  await request.post(`${fixture}/zones`, {
    data: {
      path: sensor,
      displayName: "Cabin temperature",
      units: "K",
      zones: [{ lower: 273.15, upper: 283.15, state: "alarm", message }],
    },
  });
  await request.post(`${fixture}/raise`, {
    data: {
      path,
      source,
      message,
    },
  });
  let id = "";
  await expect
    .poll(async () => {
      const response = await request.get(
        `${api}/occurrences?source=${source}&state=active`,
      );
      const occurrence = (await response.json()).items[0];
      id = occurrence?.id;
      return occurrence?.messageSample?.condition?.path;
    })
    .toBe(sensor);
  await expect
    .poll(async () => {
      const response = await request.get(`${api}/definitions?limit=100`);
      return (await response.json()).items.find(
        (item: { pathPattern: string }) => item.pathPattern === path,
      )?.name;
    })
    .toBe("Cabin temperature");
  await page.goto("/signalk-alert-center/");
  const row = page.locator(`tr[data-occurrence-id="${id}"]`);
  await expect(row).toContainText("Condition: 0–10 °C · Reading: 5 °C");
  await request.post(`${fixture}/reading`, {
    data: { path: sensor, value: 280.15 },
  });
  await expect(row).toContainText("Condition: 0–10 °C · Reading: 7 °C");
  await expect(row.locator(".alert-summary")).toContainText(message);
  await row.click();
  await expect(page.locator("#drawer-body > p").first()).toHaveText(message);
  await expect(page.locator("#drawer-body script")).toHaveCount(0);
  await expect(page.locator("#drawer-body > .alert-condition")).toContainText(
    "Condition: 0–10 °C · Reading: 5 °C",
  );
  await expect(page.locator("#event-list")).toContainText(
    "Condition: 0–10 °C · Reading: 5 °C",
  );
  // Changing metadata cannot rewrite the condition captured with this event.
  await request.post(`${fixture}/zones`, {
    data: { path: sensor, units: "K", displayName: "Renamed", zones: [] },
  });
  await expect(page.locator("#event-list")).toContainText(
    "Condition: 0–10 °C · Reading: 5 °C",
  );
  await page.screenshot({
    path: `test-results/zone-238-${test.info().project.name}.png`,
    fullPage: true,
    animations: "disabled",
  });
  await request.post(`${fixture}/clear`, { data: { path, source } });
  await request.post(`${fixture}/zones`, {
    data: { path: sensor, zones: null },
  });
});

test("shows a live condition for older active alerts without inventing historical conditions", async ({
  page,
  request,
}) => {
  const sensor = "environment.inside.oldCondition.temperature";
  const path = `notifications.${sensor}`;
  const source = `fixture.old-condition.${test.info().project.name}`;
  const fixture = "/plugins/signalk-test-fixture";
  const api = "/plugins/signalk-alert-center";
  const message =
    "environment.inside.oldCondition.temperature between 279.15 and 293.15";
  await request.post(`${fixture}/zones`, {
    data: {
      path: sensor,
      displayName: "Renamed fridge",
      units: "K",
      zones: [{ lower: 279.15, upper: 293.15, state: "alarm" }],
    },
  });
  await request.post(`${fixture}/reading`, {
    data: { path: sensor, value: 285.15 },
  });
  await request.post(`${fixture}/raise`, { data: { path, source, message } });
  let id = "";
  await expect
    .poll(async () => {
      const body = await (
        await request.get(`${api}/occurrences?source=${source}&state=active`)
      ).json();
      id = body.items[0]?.id;
      return Boolean(id);
    })
    .toBe(true);
  await page.route(
    /\/plugins\/signalk-alert-center\/occurrences(?:[/?]|$)/,
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const item of body.items ?? [body]) delete item.messageSample;
      await route.fulfill({ response, json: body });
    },
  );
  await page.goto("/signalk-alert-center/");
  const row = page.locator(`tr[data-occurrence-id="${id}"]`);
  await expect(row.locator(".alert-summary")).toContainText(message);
  await expect(row.locator(".alert-condition")).toHaveText(
    "Condition: 6–20 °C · Reading: 12 °C · Live",
  );
  await row.click();
  await expect(page.locator("#drawer-body > p").first()).toHaveText(message);
  await expect(page.locator("#drawer-body > .alert-condition")).toBeHidden();
  await expect(page.locator("#event-list .event-row")).not.toHaveCount(0);
  await expect(
    page.locator("#event-list .alert-condition:visible"),
  ).toHaveCount(0);
  await request.post(`${fixture}/clear`, { data: { path, source } });
  await request.post(`${fixture}/zones`, {
    data: { path: sensor, zones: null },
  });
  // Finish intercepted live refreshes before Playwright closes the page.
  await page.unrouteAll({ behavior: "wait" });
});

for (const [label, configuredMessage] of [
  ["absent", undefined],
  ["empty", ""],
  ["custom resembling default", "Fridge between 279.15 and 293.15"],
] as const) {
  test(`native zone with ${label} message keeps the receipt-time presentation`, async ({
    page,
    request,
  }, testInfo) => {
    const sensor = `environment.inside.nativeCondition${label.replaceAll(" ", "")}${testInfo.project.name}.temperature`;
    const path = `notifications.${sensor}`;
    const fixture = "/plugins/signalk-test-fixture";
    const api = "/plugins/signalk-alert-center";
    const custom = Boolean(configuredMessage);
    await request.post(`${fixture}/reading`, {
      data: { path: sensor, value: 285.15 },
    });
    await request.post(`${fixture}/zones`, {
      data: {
        path: sensor,
        displayName: "Fridge",
        units: "K",
        zones: [
          {
            lower: 279.15,
            upper: 293.15,
            state: "alarm",
            ...(configuredMessage === undefined
              ? {}
              : { message: configuredMessage }),
          },
        ],
      },
    });
    await request.post(`${fixture}/reading`, {
      data: { path: sensor, value: 285.15 },
    });
    let id = "";
    let originalMessage = "";
    let definitionId = "";
    await expect
      .poll(async () => {
        const body = await (
          await request.get(`${api}/occurrences?state=active&limit=100`)
        ).json();
        const occurrence = body.items.find(
          (item) =>
            item.path === path && item.source === "self.notificationhandler",
        );
        id = occurrence?.id;
        originalMessage = occurrence?.message;
        definitionId = occurrence?.definitionId;
        return occurrence?.messageSample?.condition?.messageType;
      })
      .toBe(custom ? "custom" : "default");
    expect(originalMessage).toBeTruthy();
    await page.goto("/signalk-alert-center/");
    const row = page.locator(`tr[data-occurrence-id="${id}"]`);
    await expect(row.locator(".alert-condition")).toContainText(
      "Condition: 6–20 °C · Reading: 12 °C",
    );
    if (custom)
      await expect(row.locator(".alert-summary")).toContainText(
        originalMessage,
      );
    else
      await expect(row.locator(".alert-summary")).not.toContainText(
        originalMessage,
      );
    await row.click();
    if (custom)
      await expect(page.locator("#drawer-body > p").first()).toHaveText(
        originalMessage,
      );
    else
      await expect(page.locator("#drawer-body")).not.toContainText(
        originalMessage,
      );
    const raised = page
      .locator("#event-list .event-row")
      .filter({ has: page.locator("strong", { hasText: /^raised$/ }) });
    await expect(raised).toContainText("Condition: 6–20 °C · Reading: 12 °C");
    if (custom) await expect(raised).toContainText(originalMessage);
    else await expect(raised).not.toContainText(originalMessage);
    if (label === "absent")
      await page.screenshot({
        path: `test-results/condition-default-${testInfo.project.name}.png`,
        fullPage: true,
        animations: "disabled",
      });
    await page.locator("#drawer-close").click();
    await page.locator("#alert-history-tab").click();
    const history = page
      .locator(`tr[data-history-occurrence-id="${id}"]`)
      .filter({ hasText: "Raised" });
    await expect(history).toContainText("Condition: 6–20 °C · Reading: 12 °C");
    if (custom) await expect(history).toContainText(originalMessage);
    else await expect(history).not.toContainText(originalMessage);
    await page.locator("#alerts-tab").click();
    // Receipt classification survives threshold/message removal and later history reads.
    await request.post(`${fixture}/zones`, {
      data: { path: sensor, zones: null },
    });
    const events = await (
      await request.get(`${api}/occurrences/${id}/events`)
    ).json();
    const raisedEvent = events.items.find(
      (item) => item.eventType === "raised",
    );
    expect(raisedEvent.messageSample.condition.messageType).toBe(
      custom ? "custom" : "default",
    );
    expect(raisedEvent.messageSample.message).toBe(originalMessage);
    await page.reload();
    await page
      .locator(`tr[data-definition-id="${definitionId}"]`)
      .first()
      .click();
    await expect(page.locator("#event-list")).toContainText(
      "Condition: 6–20 °C · Reading: 12 °C",
    );
    if (custom)
      await expect(page.locator("#event-list")).toContainText(originalMessage);
    else
      await expect(page.locator("#event-list")).not.toContainText(
        originalMessage,
      );
  });
}
