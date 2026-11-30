import { expect, test } from "@playwright/test";

const plugin = "/plugins/signalk-alert-center";
const fixture = "/plugins/signalk-test-fixture";

test.beforeEach(async ({ request }) => {
  await request.post(`${fixture}/seed`);
});

test("uses compact Signal K styling without overflowing the viewport", async ({
  page,
}) => {
  await page.goto("/signalk-alert-center/");
  await expect(page.locator("#definition-list tbody tr").first()).toBeVisible();
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(228, 229, 230)",
  );
  await expect(page.locator("#alerts-tab")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await expect(page.locator(".admin-link")).toHaveAttribute(
    "href",
    "../admin/",
  );
  for (const tab of ["alerts-tab", "alert-history-tab", "deliveries-tab"]) {
    await page.locator(`#${tab}`).click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  await page.locator("#alerts-tab").click();
  await expect(page.locator(".alert-state-cell.emergency").first()).toHaveCSS(
    "background-color",
    "rgb(197, 43, 39)",
  );
  await expect(page.locator(".alert-table th")).toHaveText([
    "Alert",
    "Value",
    "Age",
    "Last triggered",
    "State",
    "Actions",
  ]);
  await expect(page.locator(".alert-table th").nth(3)).toHaveCSS(
    "padding-right",
    "8px",
  );
  await expect(page.locator(".last-triggered-cell").first()).toHaveCSS(
    "padding-right",
    "8px",
  );
  await page.screenshot({
    path: `test-results/native-ui-${test.info().project.name}.png`,
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".last-triggered-cell").first()).toHaveCSS(
    "padding-right",
    "0px",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("shows alerts, opens details, edits settings, and searches sources", async ({
  page,
}) => {
  await page.goto("/signalk-alert-center/");
  await expect(page.getByRole("heading", { name: "Alerts" })).toBeVisible();
  expect(
    await page
      .locator("#unified-severity option")
      .evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value),
      ),
  ).toEqual(["", "emergency", "alarm", "warn", "alert", "normal"]);
  await expect(page.locator("#health-state")).toHaveText("Not checked");
  const diagnostics = page.locator(".system-diagnostics");
  await expect(diagnostics).not.toHaveAttribute("open", "");
  expect(
    await page
      .locator("#deliveries-panel")
      .evaluate((deliveries) =>
        Boolean(
          deliveries.compareDocumentPosition(
            document.querySelector(".system-diagnostics")!,
          ) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ),
  ).toBe(true);
  const diagnosticsSummary = diagnostics.locator("summary");
  await diagnosticsSummary.focus();
  await diagnosticsSummary.press("Enter");
  await expect(diagnostics).toHaveAttribute("open", "");
  await expect(page.locator("#health-state")).toHaveText(/healthy|degraded/);
  await expect(page.locator("#diagnostics-list")).toContainText("Database");
  await expect(page.locator("#diagnostics-list")).toContainText(
    "Startup reconciliation",
  );
  await diagnosticsSummary.press("Enter");
  await expect(diagnostics).not.toHaveAttribute("open", "");
  const fridge = page
    .locator("tr.clickable-row")
    .filter({ hasText: "Refrigerator temperature" })
    .first();
  await expect(fridge).toBeVisible();
  await fridge.click();
  await expect(page.locator("#detail-drawer")).toHaveClass(/is-open/);
  await expect(
    page.getByRole("heading", { name: "Recent occurrences" }),
  ).toBeVisible();
  const recentOccurrences = page.locator(".recent-occurrence");
  expect(await recentOccurrences.count()).toBeGreaterThan(0);
  expect(await recentOccurrences.count()).toBeLessThanOrEqual(5);
  await expect(recentOccurrences.first()).toContainText("Occurrence");
  await expect(recentOccurrences.first().locator("time")).not.toHaveText("—");
  await page.getByRole("button", { name: "Alert settings" }).click();
  await expect(page.locator("#policy-dialog")).toBeVisible();
  expect(
    await page.locator("#minimum-severity option").allTextContents(),
  ).toEqual(["normal", "alert", "warn", "alarm", "emergency"]);
  expect(
    await page.locator("#speech-minimum-severity option").allTextContents(),
  ).toEqual(["normal", "alert", "warn", "alarm", "emergency"]);
  await expect(
    page.getByRole("button", { name: "Remove stored alert" }),
  ).toBeDisabled();
  await expect(page.locator("#policy-remove-help")).toContainText(
    "Clear it in Signal K",
  );
  await expect(page.locator("#policy-inheritance-status")).toHaveText(
    "Using global defaults",
  );
  await expect(page.locator("#policy-reset")).toBeDisabled();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.locator("#drawer-close").click();

  await page.locator("#unified-search").fill("demo.fridge.sensor");
  await page
    .locator("#unified-filters")
    .getByRole("button", { name: "Apply" })
    .click();
  await expect(fridge).toBeVisible();
  await expect(page.locator("#definition-list")).not.toContainText(
    "High water detected",
  );
});

test("displays zone bounds using Signal K preferred units", async ({
  page,
}) => {
  await page.route("**/signalk/v1/api/vessels/self/**/meta", (route) =>
    route.fulfill({
      json: {
        units: "K",
        displayUnits: { formula: "value - 273.15", symbol: "°C" },
      },
    }),
  );
  await page.goto("/signalk-alert-center/");
  await page
    .locator("tr.clickable-row")
    .filter({ hasText: "Refrigerator temperature" })
    .first()
    .click();
  await expect(page.locator(".drawer-zones")).toContainText("°C");
  await expect(page.locator(".drawer-zones")).not.toContainText(" K");
});

test("refreshes from the live event stream without a page reload", async ({
  page,
  request,
}) => {
  await page.goto("/signalk-alert-center/");
  const marker = `Browser SSE ${Date.now()}`;
  await request.post(`${fixture}/raise`, {
    data: { source: `browser.sse.${Date.now()}`, message: marker },
  });
  await expect(page.locator("#definition-list")).toContainText(marker);
});

test("shows alert updates in a separate history tab without delivery data", async ({
  page,
}) => {
  await page.goto("/signalk-alert-center/#history");
  await expect(page.locator("#alert-history-panel")).toBeVisible();
  await expect(page.locator("#alerts-panel")).toBeHidden();
  await expect(page.locator("#deliveries-panel")).toBeHidden();
  await expect(page.locator("#alert-history-list")).toContainText(
    "Refrigerator temperature",
  );
  await expect(page.locator("#alert-history-list")).toContainText("raised");
  await expect(page.locator("#alert-history-list")).not.toContainText(
    "Notification service",
  );

  await page.locator(".alert-history-row").first().click();
  await expect(page.locator("#detail-drawer")).toHaveClass(/is-open/);
  await expect(
    page.getByRole("heading", { name: "Recent occurrences" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Occurrence timeline" }),
  ).toBeVisible();
  await expect(page.locator("#drawer-body")).not.toContainText(
    "Notifier outcomes",
  );
});

test("labels suppressed audio as skipped in the queue and attempt history", async ({
  page,
}) => {
  const delivery = {
    id: "skipped-audio",
    state: "delivered",
    remoteId: "suppressed:method",
    transportInstanceId: "Speakers",
    attemptCount: 1,
    deliveredAt: "2026-10-08T10:00:00Z",
    service: { name: "Speakers", type: "wyoming" },
  };
  await page.route(
    /\/plugins\/signalk-alert-center\/deliveries(?:\/.*)?(?:\?.*)?$/,
    (route) => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({
        json: path.endsWith("/attempts")
          ? {
              items: [
                {
                  attemptNumber: 1,
                  outcome: "delivered",
                  remoteId: "suppressed:method",
                },
              ],
            }
          : path.endsWith("/skipped-audio")
            ? delivery
            : { items: [delivery], total: 1 },
      });
    },
  );
  await page.goto("/signalk-alert-center/#deliveries");
  const row = page.locator("[data-delivery-id='skipped-audio']");
  await expect(row.locator(".status-pill")).toHaveText("Skipped");
  await expect(row.locator(".status-pill")).toHaveCSS(
    "background-color",
    "rgb(233, 236, 239)",
  );
  await expect(row.locator(".delivery-skip-reason")).toHaveText(
    "Audio disabled by Signal K",
  );
  // Live updates replace rows. Measure both elements in one browser task rather
  // than taking separate bounding boxes across a possible refresh.
  await expect
    .poll(() =>
      row.evaluateAll((rows) => {
        const badge = rows[0]
          ?.querySelector(".status-pill")
          ?.getBoundingClientRect();
        const reason = rows[0]
          ?.querySelector(".delivery-skip-reason")
          ?.getBoundingClientRect();
        return Boolean(
          badge?.height && reason?.height && reason.top >= badge.bottom,
        );
      }),
    )
    .toBe(true);
  await page.screenshot({
    path: `test-results/skipped-${test.info().project.name}.png`,
    fullPage: true,
  });
  await row.click();
  await expect(page.locator("#delivery-dialog-body")).toContainText(
    "Audio disabled by Signal K",
  );
  await expect(page.locator("#delivery-attempt-list")).toContainText(
    "Attempt 1 · Skipped",
  );
  await expect(page.locator("#delivery-dialog")).not.toContainText(
    "suppressed:method",
  );
  await expect(page.locator("#delivery-attempt-list")).not.toContainText(
    "delivered",
  );
});

test("opens, retries, and deletes failed deliveries", async ({ page }) => {
  let retryCount = 0;
  let deleteCount = 0;
  let bulkDeleteCount = 0;
  const delivery = {
    id: "delivery-1",
    alertId: "occurrence-4",
    transportInstanceId: "Bridge alerts",
    state: "failed_retryable",
    attemptCount: 1,
    lastAttemptAt: "2026-09-10T12:01:00.000Z",
    nextAttemptAt: "2026-09-10T12:02:00.000Z",
    lastErrorCode: "DELIVERY_TIMEOUT",
    lastErrorMessage: "Notification service did not respond",
    createdAt: "2026-09-10T12:00:00.000Z",
    updatedAt: "2026-09-10T12:01:00.000Z",
    alert: {
      occurrenceId: "occurrence-4",
      occurrenceNumber: 4,
      name: "High water",
      path: "notifications.bilge.highWater",
      message: "Port bilge water level is high",
    },
    service: { id: "Bridge alerts", name: "Bridge alerts", type: "ntfy" },
  };
  await page.route(
    /\/plugins\/signalk-alert-center\/deliveries(?:\/.*)?(?:\?.*)?$/,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/delivery-1/retry")) {
        retryCount += 1;
        return route.fulfill({ json: { status: "scheduled" } });
      }
      if (
        url.pathname.endsWith("/delivery-1") &&
        route.request().method() === "DELETE"
      ) {
        deleteCount += 1;
        return route.fulfill({ json: { status: "deleted" } });
      }
      if (
        url.pathname.endsWith("/deliveries") &&
        route.request().method() === "DELETE"
      ) {
        bulkDeleteCount += 1;
        return route.fulfill({ json: { status: "deleted", count: 2 } });
      }
      if (url.pathname.endsWith("/delivery-1/attempts"))
        return route.fulfill({
          json: {
            items: [
              {
                id: 1,
                deliveryId: "delivery-1",
                attemptNumber: 1,
                startedAt: "2026-09-10T12:00:30.000Z",
                finishedAt: "2026-09-10T12:01:00.000Z",
                outcome: "failed_retryable",
                errorCode: "DELIVERY_TIMEOUT",
                errorMessage: "Notification service did not respond",
              },
            ],
          },
        });
      if (url.pathname.endsWith("/delivery-1"))
        return route.fulfill({ json: delivery });
      return route.fulfill({ json: { items: [delivery], total: 7 } });
    },
  );

  await page.goto("/signalk-alert-center/");
  await expect(page.locator("#alerts-panel")).toBeVisible();
  await expect(page.locator("#deliveries-panel")).toBeHidden();
  await page.getByRole("tab", { name: /Deliveries/ }).click();
  await expect(page.locator("#alerts-panel")).toBeHidden();
  await expect(page.locator("#deliveries-panel")).toBeVisible();
  await expect(page.locator("#delivery-tab-count")).toHaveAttribute(
    "title",
    /undelivered/,
  );
  await page.locator("[data-delivery-id='delivery-1']").click();
  await expect(page.locator("#delivery-dialog")).toBeVisible();
  await expect(page.locator("#delivery-dialog-body")).toContainText(
    "Bridge alerts · ntfy",
  );
  await expect(page.locator("#delivery-attempt-list")).toContainText(
    "Attempt 1 · failed retryable",
  );
  await page.getByRole("button", { name: "Retry this delivery" }).click();
  await expect(page.locator("#delivery-dialog-result")).toContainText(
    "scheduled for retry",
  );
  expect(retryCount).toBe(1);

  page.once("dialog", (dialog) => dialog.accept());
  await page
    .getByRole("button", { name: "Delete this failed delivery" })
    .click();
  await expect(page.locator("#delivery-dialog")).toBeHidden();
  expect(deleteCount).toBe(1);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Delete all failed" }).click();
  await expect(page.locator("#delivery-bulk-result")).toContainText(
    "2 failed deliveries deleted",
  );
  expect(bulkDeleteCount).toBe(1);
});

test("shows an empty Deliveries tab", async ({ page }) => {
  await page.route(`**${plugin}/deliveries**`, (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto("/signalk-alert-center/#deliveries");
  await expect(page.locator("#deliveries-panel")).toBeVisible();
  await expect(page.locator("#delivery-list")).toContainText(
    "No deliveries found",
  );
});

test("shows tracked Wyoming aggregate and satellite playback", async ({
  page,
}) => {
  const delivery = {
    id: "wyoming-delivery-1",
    alertId: "occurrence-audio",
    transportInstanceId: "Cabin audio",
    operation: "trigger",
    cycle: 1,
    state: "delivered",
    attemptCount: 1,
    deliveredAt: "2026-09-10T12:01:00.000Z",
    createdAt: "2026-09-10T12:00:00.000Z",
    updatedAt: "2026-09-10T12:01:00.000Z",
    remoteId: "sound:sound-1",
    alert: {
      occurrenceId: "occurrence-audio",
      name: "Anchor alarm",
      path: "notifications.navigation.anchor",
      message: "Anchor dragging",
    },
    service: { id: "Cabin audio", name: "Cabin audio", type: "wyoming" },
    playback: [
      {
        announcementId: "sound-1",
        deliveryId: "wyoming-delivery-1",
        kind: "sound",
        state: "partial",
        createdAt: "2026-09-10T12:00:59.000Z",
        updatedAt: "2026-09-10T12:01:02.000Z",
        terminalAt: "2026-09-10T12:01:02.000Z",
        targets: {
          salon: {
            state: "played",
            finishedAt: "2026-09-10T12:01:01.000Z",
          },
          bridge: {
            state: "unknown",
            finishedAt: "2026-09-10T12:01:02.000Z",
            error: "connection closed before confirmation",
          },
        },
      },
    ],
  };
  await page.route(
    /\/plugins\/signalk-alert-center\/deliveries(?:\/.*)?(?:\?.*)?$/,
    (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/wyoming-delivery-1/attempts"))
        return route.fulfill({ json: { items: [] } });
      if (url.pathname.endsWith("/wyoming-delivery-1"))
        return route.fulfill({ json: delivery });
      return route.fulfill({ json: { items: [delivery] } });
    },
  );

  await page.goto("/signalk-alert-center/#deliveries");
  await expect(page.locator("#delivery-list")).toContainText(
    "Playback: sound partial",
  );
  await page.locator("[data-delivery-id='wyoming-delivery-1']").click();
  await expect(page.locator("#delivery-dialog-body")).toContainText(
    "Played” confirms completion reported by the satellite process",
  );
  await expect(page.locator("#delivery-dialog-body")).toContainText("salon");
  await expect(page.locator("#delivery-dialog-body")).toContainText(
    "connection closed before confirmation",
  );
});

test("surfaces authentication failures", async ({ page }) => {
  await page.route(`**${plugin}/**`, async (route) => {
    if (route.request().url().endsWith("/events")) return route.abort();
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: '{"error":"unauthorized"}',
    });
  });
  await page.goto("/signalk-alert-center/");
  await expect(page.locator("#login")).toBeVisible();
  await expect(page.locator("#error")).toContainText("Sign in to Signal K");
});

test("tests a PagerDuty alert and resolve without overlapping clicks", async ({
  page,
}) => {
  let calls = 0;
  const operations: string[] = [];
  await page.route(`**${plugin}/status`, async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    await route.fulfill({
      response,
      json: {
        ...status,
        services: [
          {
            id: "Test PagerDuty",
            name: "Test PagerDuty",
            type: "pagerduty",
            enabled: true,
            pendingCount: 0,
          },
        ],
      },
    });
  });
  await page.route(
    `**${plugin}/notifiers/Test%20PagerDuty/test`,
    async (route) => {
      calls += 1;
      const body = route.request().postDataJSON() as { operation: string };
      operations.push(body.operation);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        json: {
          status: "success",
          category: "success",
          message:
            body.operation === "resolve"
              ? "PagerDuty accepted the test-incident resolve event."
              : "PagerDuty accepted the test alert. A real test incident was opened or updated.",
          durationMs: 250,
          operation: body.operation,
          service: { id: "Test PagerDuty", type: "pagerduty" },
        },
      });
    },
  );

  await page.goto("/signalk-alert-center/");
  await page.locator(".system-diagnostics summary").click();
  const card = page.locator(".service-test-card").filter({
    hasText: "Test PagerDuty",
  });
  const alertButton = card.getByRole("button", { name: "Test alert" });
  await alertButton.click();
  const inFlightButton = card.getByRole("button", { name: "Testing…" });
  await expect(inFlightButton).toBeDisabled();
  await inFlightButton.dispatchEvent("click");
  await expect(card.getByRole("status")).toContainText("real test incident");
  expect(calls).toBe(1);

  await card.getByRole("button", { name: "Test resolve" }).click();
  await expect(card.getByRole("status")).toContainText("resolve event");
  expect(calls).toBe(2);
  expect(operations).toEqual(["send", "resolve"]);
  await page.unrouteAll({ behavior: "wait" });
});

test("saves a Telegram service and selects it as a default", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Configuration is shared by both browser projects.",
  );

  await page.goto("/admin/#/apps/configuration/signalk-alert-center");
  await expect(
    page.getByRole("heading", { name: "Alert Center settings" }),
  ).toBeVisible();
  await page.screenshot({
    path: "test-results/native-settings.png",
    fullPage: true,
  });
  expect(
    await page
      .getByLabel("Lowest severity sent")
      .locator("option")
      .allTextContents(),
  ).toEqual(["normal", "alert", "warn", "alarm", "emergency"]);
  await page
    .getByRole("button", { name: "Notification services", exact: true })
    .click();
  await page.getByRole("button", { name: "Add notification service" }).click();
  const service = page.getByTestId("notification-service").nth(0);
  await expect(service.getByText(/^Service \d+$/)).toBeVisible();
  await expect(
    service.getByText("Unnamed service", { exact: true }),
  ).toBeVisible();
  await service.getByLabel("Service name").fill("Bridge");
  await expect(service.getByText("Bridge", { exact: true })).toBeVisible();
  await service.getByLabel("Service type").selectOption("telegram");
  expect(
    await service
      .getByLabel("Lowest severity sent")
      .locator("option")
      .allTextContents(),
  ).toEqual(["normal", "alert", "warn", "alarm", "emergency"]);
  await service
    .getByLabel("Telegram bot token")
    .fill("123456:browser-test-bot-token");
  await service.getByLabel("Telegram chat ID").fill("-1001234567890");
  await service
    .getByLabel("Repeat while the alert remains active (seconds)")
    .fill("300");
  await service.getByLabel("Send Telegram messages silently").check();
  await service
    .getByRole("checkbox", { name: "Enable quiet hours", exact: true })
    .check();
  await service
    .getByLabel("Quiet hours time basis", { exact: true })
    .selectOption("specific");
  await service
    .getByRole("checkbox", { name: "Enable quiet hours", exact: true })
    .check();
  await service.getByLabel("Quiet hours start", { exact: true }).fill("22:00");
  await service.getByLabel("Quiet hours end", { exact: true }).fill("07:00");
  await service
    .getByLabel("Quiet hours timezone", { exact: true })
    .fill("America/Curacao");
  await service
    .getByRole("combobox", {
      name: "Lowest severity during quiet hours",
      exact: true,
    })
    .selectOption("alarm");

  await page.getByRole("button", { name: "Add notification service" }).click();
  const backup = page.getByTestId("notification-service").nth(1);
  await backup.getByLabel("Service name").fill("Backup");
  await backup.getByLabel("ntfy topic").fill("backup-alerts");
  const failureRoutes = service.locator("label").filter({
    hasText: "Send delivery failure alerts through",
  });
  await failureRoutes.getByRole("button").click();
  await failureRoutes.getByRole("checkbox", { name: /Backup/ }).check();
  await page
    .getByRole("button", { name: "Alert defaults", exact: true })
    .click();
  await page
    .getByRole("button", { name: /Default notification services/ })
    .click();
  await page.getByRole("checkbox", { name: /Bridge/ }).check();
  const savedRequest = page.waitForResponse(
    (response) =>
      response
        .url()
        .includes("/skServer/plugins/signalk-alert-center/config") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save changes" }).click();
  const saved = await savedRequest;
  expect(saved.ok()).toBe(true);
  const savedConfig = saved.request().postDataJSON().configuration;
  expect(
    savedConfig.notifiers.find((item) => item.name === "Bridge").quietHours,
  ).toEqual({
    enabled: true,
    start: "22:00",
    end: "07:00",
    timeZone: "America/Curacao",
    minimumSeverity: "alarm",
  });
  expect(
    savedConfig.notifiers.find((item) => item.name === "Bridge")
      .failureNotifierIds,
  ).toEqual(["Backup"]);
  await expect(page.getByText("Save requested.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Errors" })).toHaveCount(0);
});

test("offers database reset as a confirmed action", async ({ page }) => {
  await page.goto("/admin/#/apps/configuration/signalk-alert-center");
  await page.getByRole("button", { name: "Storage & advanced" }).click();
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("permanently deletes");
    await dialog.dismiss();
  });
  await page.getByRole("button", { name: "Reset database" }).click();
  await expect(
    page.getByRole("button", { name: "Reset database" }),
  ).toBeEnabled();
});

test("explains internet state and connection control in user-facing terms", async ({
  page,
}) => {
  await page.goto("/admin/#/apps/configuration/signalk-alert-center");
  await page.getByRole("button", { name: "Connectivity", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Internet status and connection control",
    }),
  ).toBeVisible();
  await expect(page.getByText(/network\.internet\.state/)).toBeVisible();
  await expect(
    page.getByLabel("Allow Alert Center to control the internet connection"),
  ).toBeVisible();
  await expect(
    page.getByLabel(
      "Turn off an Alert Center-started connection after (seconds)",
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      /turns a connection off only when it originally turned it on/,
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      /connection control remains blocked until a valid shared state/,
    ),
  ).toBeVisible();
});

test("confirms stored alert removal inside an embedded dashboard", async ({
  page,
  request,
}) => {
  const path = `notifications.test.appDockRemoval.${test.info().project.name}`;
  const source = "fixture.appDockRemoval";
  await request.post(`${fixture}/raise`, { data: { path, source } });
  await request.post(`${fixture}/clear`, { data: { path, source } });
  await page.route("**/appdock-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<iframe title="Alert Center" sandbox="allow-scripts allow-same-origin" src="/signalk-alert-center/" style="width:100%;height:95vh"></iframe>',
    }),
  );
  await page.goto("/appdock-test");
  const frame = page.frameLocator('iframe[title="Alert Center"]');
  const row = frame.locator(`tr[data-definition-id]:has([title="${path}"])`);
  await row.click();
  await frame.getByRole("button", { name: "Alert settings" }).click();
  const remove = frame.getByRole("button", { name: "Remove stored alert" });
  await remove.click();
  await frame.getByRole("button", { name: "Keep alert" }).click();
  await expect(remove).toBeFocused();
  await remove.click();
  const deleted = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      response.url().includes(`${plugin}/definitions/`),
  );
  await frame.getByRole("button", { name: "Permanently remove" }).click();
  expect((await deleted).status()).toBe(200);
  await expect(row).toHaveCount(0);
});
