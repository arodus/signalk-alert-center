import assert from "node:assert/strict";

const signalkUrl = process.env.SIGNALK_URL ?? "http://127.0.0.1:3000";
const mockUrl = process.env.NOTIFIER_MOCK_URL ?? "http://127.0.0.1:18080";

async function json(url, options) {
  const response = await fetch(url, options);
  assert.equal(
    response.ok,
    true,
    `${options?.method ?? "GET"} ${url}: ${response.status}`,
  );
  return response.status === 204 ? undefined : response.json();
}

async function eventually(load, predicate, label) {
  let value;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      value = await load();
      if (predicate(value)) return value;
    } catch (error) {
      value = { transientError: String(error) };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.fail(`${label}: ${JSON.stringify(value)}`);
}

function notificationValues(value) {
  if (!value || typeof value !== "object") return [];
  const direct = value.value;
  return [
    ...(direct && typeof direct === "object" ? [direct] : []),
    ...Object.values(value).flatMap(notificationValues),
  ];
}

await json(`${mockUrl}/reset`, { method: "POST" });
await json(`${mockUrl}/outcomes`, {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify([
    { status: 503, headers: { "retry-after": "1" }, body: "retry" },
    { status: 204 },
  ]),
});
let response = await fetch(`${mockUrl}/probe`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-fixture": "one" },
  body: JSON.stringify({ attempt: 1 }),
});
assert.equal(response.status, 503);
response = await fetch(`${mockUrl}/probe`, { method: "POST" });
assert.equal(response.status, 204);
const captured = await json(`${mockUrl}/requests`);
assert.equal(captured.length, 2);
assert.deepEqual(captured[0].json, { attempt: 1 });
assert.equal(captured[0].headers["x-fixture"], "one");

const serverDiscovery = await json(`${signalkUrl}/signalk`);
const eventController = new AbortController();
const eventResponse = await fetch(
  `${signalkUrl}/plugins/signalk-alert-center/events`,
  { signal: eventController.signal },
);
assert.equal(eventResponse.status, 200);
assert.match(
  eventResponse.headers.get("content-type") ?? "",
  /text\/event-stream/,
);
const eventChunk = new TextDecoder().decode(
  (await eventResponse.body.getReader().read()).value,
);
assert.match(eventChunk, /event: change/);
eventController.abort();
await json(`${signalkUrl}/plugins/signalk-test-fixture/reset`, {
  method: "POST",
});
await json(`${signalkUrl}/plugins/signalk-test-fixture/internet`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ state: "captive" }),
});
await eventually(
  () => json(`${signalkUrl}/plugins/signalk-alert-center/status`),
  (status) =>
    status.connectivity.internetAvailability.state === "captive" &&
    status.connectivity.internetAvailability.available === false,
  "captive Internet state was not observed",
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/internet`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ state: "metered" }),
});
await eventually(
  () => json(`${signalkUrl}/plugins/signalk-alert-center/status`),
  (status) =>
    status.connectivity.internetAvailability.state === "metered" &&
    status.connectivity.internetAvailability.available === true,
  "metered Internet state was not observed",
);
const definitionPage = await eventually(
  () =>
    json(`${signalkUrl}/plugins/signalk-alert-center/definitions?limit=100`),
  (page) =>
    page.items.some(
      (item) =>
        item.pathPattern ===
        "notifications.environment.inside.refrigerator.temperature",
    ),
  "zone definition was not discovered",
);
const definition = definitionPage.items.find(
  (item) =>
    item.pathPattern ===
    "notifications.environment.inside.refrigerator.temperature",
);
assert.equal(definition.name, "Refrigerator temperature");
const updatedDefinition = await json(
  `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(definition.id)}/policy`,
  {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      oneTime: true,
      minimumSeverity: "alarm",
      activationDelaySeconds: 2,
      connectivity: { mode: "queue" },
      notifierIds: [],
      notifierRepeatOverrides: {},
    }),
  },
);
assert.equal(updatedDefinition.policy.oneTime, true);
assert.equal(updatedDefinition.policy.activationDelaySeconds, 2);
await json(`${signalkUrl}/plugins/signalk-test-fixture/raise`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    source: "fixture.acceptance",
    message: "Acceptance alert",
    location: "Engine room port",
  }),
});
const fixture = await json(`${signalkUrl}/plugins/signalk-test-fixture/state`);
assert.equal(fixture.zonePath, "environment.inside.refrigerator.temperature");
assert.equal(
  fixture.events.some(
    (event) =>
      event.path ===
        "notifications.environment.inside.refrigerator.temperature" &&
      event.source === "fixture.acceptance",
  ),
  true,
);
const occurrencePage = await eventually(
  () =>
    json(
      `${signalkUrl}/plugins/signalk-alert-center/occurrences?definitionId=${encodeURIComponent(definition.id)}&limit=20`,
    ),
  (page) => page.items.length === 1,
  "raised occurrence was not persisted",
);
const occurrence = occurrencePage.items[0];
assert.equal(occurrence.oneTime, true);
assert.equal(occurrence.message, "Acceptance alert");
assert.equal(occurrence.location, "Engine room port");
const events = await json(
  `${signalkUrl}/plugins/signalk-alert-center/occurrences/${occurrence.id}/events`,
);
assert.equal(
  events.items.some((event) => event.eventType === "raised"),
  true,
);
const alertHistory = await json(
  `${signalkUrl}/plugins/signalk-alert-center/alert-history?definitionId=${encodeURIComponent(definition.id)}&limit=20`,
);
const raisedHistory = alertHistory.items.find(
  (event) => event.alertId === occurrence.id && event.eventType === "raised",
);
assert.equal(Boolean(raisedHistory), true);
assert.equal(raisedHistory.message, "Acceptance alert");
assert.equal(raisedHistory.location, "Engine room port");
assert.equal(
  events.items.find((event) => event.eventType === "raised").location,
  "Engine room port",
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/raise`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    source: "fixture.acceptance",
    message: "Acceptance alert",
    location: "Engine room starboard",
  }),
});
await eventually(
  () =>
    json(
      `${signalkUrl}/plugins/signalk-alert-center/occurrences/${occurrence.id}`,
    ),
  (item) => item.location === "Engine room starboard",
  "location-only update was not persisted",
);
const locationEvents = await json(
  `${signalkUrl}/plugins/signalk-alert-center/occurrences/${occurrence.id}/events`,
);
assert.equal(
  locationEvents.items.filter((event) => event.eventType === "raised").length,
  1,
);
assert.equal(
  locationEvents.items.find((event) => event.eventType === "location_changed")
    .location,
  "Engine room starboard",
);
assert.equal(
  locationEvents.items.find((event) => event.eventType === "raised").location,
  "Engine room port",
);
assert.equal(Object.hasOwn(raisedHistory, "deliveries"), false);
const activeRemoval = await fetch(
  `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(definition.id)}`,
  { method: "DELETE" },
);
assert.equal(activeRemoval.status, 409);

const summary = await json(
  `${signalkUrl}/plugins/signalk-alert-center/summary`,
);
assert.equal(typeof summary.alerts.undeliveredDelivery, "number");
assert.equal(
  summary.alerts.undeliveredDelivery >= summary.alerts.pendingDelivery,
  true,
);
assert.equal(Object.hasOwn(summary, "database"), false);
const withoutTotal = await json(
  `${signalkUrl}/plugins/signalk-alert-center/deliveries?limit=1&includeTotal=false`,
);
assert.equal(Object.hasOwn(withoutTotal, "total"), false);
const withTotal = await json(
  `${signalkUrl}/plugins/signalk-alert-center/deliveries?limit=1`,
);
assert.equal(typeof withTotal.total, "number");
assert.deepEqual(
  withoutTotal.items.map((item) => item.id),
  withTotal.items.map((item) => item.id),
);
const status = await json(`${signalkUrl}/plugins/signalk-alert-center/status`);
assert.equal(status.alerts.total >= 1, true);
assert.equal(
  ["healthy", "degraded", "fault"].includes(status.health.state),
  true,
);
assert.equal(status.database.healthy, true);
assert.equal(status.database.schemaVersion, 6);
assert.equal(status.reconciliation.state, "complete");
assert.equal(typeof status.scheduler.running, "boolean");
assert.equal(Array.isArray(status.services), true);
const alerts = await json(`${signalkUrl}/plugins/signalk-alert-center/alerts`);
assert.equal(
  alerts.some(
    (alert) =>
      alert.pathPattern ===
      "notifications.environment.inside.refrigerator.temperature",
  ),
  true,
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/clear`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ source: "fixture.acceptance" }),
});
await json(`${signalkUrl}/plugins/signalk-test-fixture/raise`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    source: "fixture.acceptance",
    message: "Acceptance alert again",
  }),
});
const repeated = await eventually(
  () =>
    json(
      `${signalkUrl}/plugins/signalk-alert-center/occurrences?definitionId=${encodeURIComponent(definition.id)}&limit=20`,
    ),
  (page) => page.items.length === 2,
  "re-raised occurrence was not persisted",
);
assert.notEqual(repeated.items[0].id, occurrence.id);
await json(`${signalkUrl}/plugins/signalk-test-fixture/clear`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ source: "fixture.acceptance" }),
});
await eventually(
  () =>
    json(
      `${signalkUrl}/plugins/signalk-alert-center/occurrences/${repeated.items[0].id}`,
    ),
  (item) => item.state === "cleared",
  "re-raised occurrence did not clear",
);
await json(
  `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(definition.id)}`,
  { method: "DELETE" },
);
const removedDefinition = await fetch(
  `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(definition.id)}`,
);
assert.equal(removedDefinition.status, 404);
const removedOccurrences = await json(
  `${signalkUrl}/plugins/signalk-alert-center/occurrences?definitionId=${encodeURIComponent(definition.id)}&limit=20`,
);
assert.equal(removedOccurrences.items.length, 0);

const seeded = await json(`${signalkUrl}/plugins/signalk-test-fixture/seed`, {
  method: "POST",
});
assert.equal(seeded.published, 12);
const demoOccurrences = await eventually(
  () =>
    json(`${signalkUrl}/plugins/signalk-alert-center/occurrences?limit=100`),
  (page) => page.items.length >= 9,
  "demo deltas were not persisted",
);
assert.equal(
  demoOccurrences.items.filter(
    (item) => item.path === "notifications.bilge.highWater",
  ).length,
  2,
);

const plugins = await json(`${signalkUrl}/skServer/plugins`);
const notifierPlugin = plugins.find(
  (plugin) => plugin.id === "signalk-alert-center",
);
assert.ok(notifierPlugin, "alert center is listed by Signal K");
const configurationWithTestService = {
  ...notifierPlugin.data.configuration,
  notifiers: [
    {
      name: "Acceptance ntfy",
      type: "ntfy",
      server: "http://notifier-mock:8080",
      topic: "manual-test",
    },
    {
      name: "Acceptance template",
      type: "ntfy",
      server: "http://notifier-mock:8080",
      topic: "template-test",
      messageTemplate: "Notice: {severity}",
    },
  ],
};
await json(`${signalkUrl}/skServer/plugins/signalk-alert-center/config`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    ...notifierPlugin.data,
    configuration: configurationWithTestService,
  }),
});
await eventually(
  () => json(`${signalkUrl}/plugins/signalk-alert-center/notifiers`),
  (page) => page.items.some((item) => item.id === "Acceptance ntfy"),
  "test notification service was not configured",
);
const serviceHealth = await eventually(
  () =>
    json(
      `${signalkUrl}/signalk/v1/api/vessels/self/notifications/plugins/signalkAlertCenter/services`,
    ),
  (tree) =>
    notificationValues(tree).some(
      (value) =>
        value.state === "normal" && value.data?.serviceId === "Acceptance ntfy",
    ),
  "notification service health was not published to Signal K",
);
assert.equal(
  notificationValues(serviceHealth).some(
    (value) =>
      value.state === "normal" && value.data?.serviceId === "Acceptance ntfy",
  ),
  true,
);
const occurrencesBeforeTest = await json(
  `${signalkUrl}/plugins/signalk-alert-center/occurrences?limit=100`,
);
const deliveriesBeforeTest = await json(
  `${signalkUrl}/plugins/signalk-alert-center/deliveries?limit=100`,
);
await json(`${mockUrl}/reset`, { method: "POST" });
const serviceTest = await json(
  `${signalkUrl}/plugins/signalk-alert-center/notifiers/${encodeURIComponent("Acceptance ntfy")}/test`,
  {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "send" }),
  },
);
assert.equal(serviceTest.status, "success");
assert.equal(serviceTest.category, "success");
assert.equal(serviceTest.service.id, "Acceptance ntfy");
const testRequests = await json(`${mockUrl}/requests`);
assert.equal(testRequests.length, 1);
assert.equal(testRequests[0].url, "/manual-test");
assert.equal(testRequests[0].headers.title, "TEST: Signal K Alert Center");
assert.match(testRequests[0].body, /not a vessel alert/);
const occurrencesAfterTest = await json(
  `${signalkUrl}/plugins/signalk-alert-center/occurrences?limit=100`,
);
const deliveriesAfterTest = await json(
  `${signalkUrl}/plugins/signalk-alert-center/deliveries?limit=100`,
);
assert.deepEqual(
  occurrencesAfterTest.items.map((item) => item.id),
  occurrencesBeforeTest.items.map((item) => item.id),
);
assert.deepEqual(
  deliveriesAfterTest.items.map((item) => item.id),
  deliveriesBeforeTest.items.map((item) => item.id),
);
// Exercise the running server's preference resolver, not just a mocked formula.
await json(`${signalkUrl}/plugins/signalk-test-fixture/unit-metadata`, {
  method: "POST",
});
const convertedDefinition =
  "path:notifications.environment.inside.refrigerator.temperature";
await json(
  `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(convertedDefinition)}/policy`,
  {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      notifierIds: ["Acceptance ntfy"],
      minimumSeverity: "normal",
      activationDelaySeconds: 0,
    }),
  },
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/zones`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    path: "environment.inside.refrigerator.temperature",
    units: "K",
    zones: [
      {
        lower: 273.15,
        upper: 293.15,
        state: "alarm",
        message: "Fridge 283.15 K",
      },
    ],
  }),
});
await json(`${signalkUrl}/plugins/signalk-test-fixture/reading`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ value: 283.15 }),
});
await json(`${signalkUrl}/plugins/signalk-test-fixture/raise`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    source: "unit-conversion",
    message: "Fridge 283.15 K",
  }),
});
await eventually(
  () => json(`${mockUrl}/requests`),
  (requests) =>
    requests.some(
      (request) =>
        request.body.includes("Fridge 283.15 K") &&
        request.body.includes("Condition: 32–68 °F · Reading: 50 °F"),
    ),
  "outgoing message did not honor Signal K Fahrenheit path preference",
);
// Native zones classify the message from metadata, not from sentence matching.
const nativeSensor = "environment.inside.defaultMessage.temperature";
await json(`${signalkUrl}/plugins/signalk-test-fixture/reading`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ path: nativeSensor, value: 270 }),
});
await json(`${signalkUrl}/plugins/signalk-test-fixture/zones`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    path: nativeSensor,
    units: "K",
    zones: [{ lower: 279.15, upper: 293.15, state: "alarm" }],
  }),
});
const nativeDefinitions = await eventually(
  () =>
    json(`${signalkUrl}/plugins/signalk-alert-center/definitions?limit=100`),
  (page) =>
    page.items.some(
      (item) => item.pathPattern === `notifications.${nativeSensor}`,
    ),
  "native test definition was not discovered",
);
const nativeDefinition = nativeDefinitions.items.find(
  (item) => item.pathPattern === `notifications.${nativeSensor}`,
);
await json(
  `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(nativeDefinition.id)}/policy`,
  {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      notifierIds: ["Acceptance ntfy", "Acceptance template"],
      activationDelaySeconds: 0,
    }),
  },
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/reading`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ path: nativeSensor, value: 285.15 }),
});
const nativeDefault = await eventually(
  () =>
    json(
      `${signalkUrl}/plugins/signalk-alert-center/occurrences?state=active&limit=100`,
    ),
  (page) =>
    page.items.some(
      (item) =>
        item.path === `notifications.${nativeSensor}` &&
        item.source === "self.notificationhandler" &&
        item.messageSample?.condition?.messageType === "default",
    ),
  "native default message was not classified from zone metadata",
);
const defaultOccurrence = nativeDefault.items.find(
  (item) =>
    item.path === `notifications.${nativeSensor}` &&
    item.source === "self.notificationhandler",
);
await eventually(
  () => json(`${mockUrl}/requests`),
  (requests) =>
    requests.some(
      (request) =>
        request.headers.title === `ALARM: notifications.${nativeSensor}` &&
        request.body.includes("Condition: 6–20 °C · Reading: 12 °C") &&
        !request.body.includes(defaultOccurrence.message),
    ),
  "default zone delivery did not replace the generated sentence with its condition",
);
await eventually(
  () => json(`${mockUrl}/requests`),
  (requests) =>
    requests.some(
      (request) =>
        request.url === "/template-test" && request.body === "Notice: alarm",
    ),
  "notifier template without {message} received unrequested content",
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/zones`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ path: nativeSensor, zones: null }),
});
await json(`${signalkUrl}/skServer/plugins/signalk-alert-center/config`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    ...notifierPlugin.data,
    configuration: {
      ...configurationWithTestService,
      maintenance: { resetDatabase: true },
    },
  }),
});
await eventually(
  () => json(`${signalkUrl}/skServer/plugins`),
  (items) => {
    const plugin = items.find((item) => item.id === "signalk-alert-center");
    return plugin?.data.configuration?.maintenance?.resetDatabase === false;
  },
  "one-shot database reset setting was not cleared",
);
await eventually(
  () =>
    json(`${signalkUrl}/plugins/signalk-alert-center/occurrences?limit=100`),
  (page) => !page.items.some((item) => item.id === occurrence.id),
  "database reset retained an old occurrence",
);
await eventually(
  () =>
    json(
      `${signalkUrl}/plugins/signalk-alert-center/definitions/${encodeURIComponent(definition.id)}`,
    ),
  (item) => item.policy.activationDelaySeconds === 0,
  "database reset did not restore the default alert policy",
);

// Exercise real Signal K PUT registration and plugin restart persistence.
const snoozeApi = `${signalkUrl}/plugins/signalk-alert-center/snooze`;
const putSnooze = (name, value) =>
  json(
    `${signalkUrl}/signalk/v1/api/vessels/self/digital/alertCenter/snooze/${name}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    },
  );
const putQuietHoursEnabled = (value) =>
  json(
    `${signalkUrl}/signalk/v1/api/vessels/self/digital/alertCenter/quietHours/enabled`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    },
  );
await putSnooze("duration", 900);
const snoozeBefore = await json(snoozeApi);
assert.equal(snoozeBefore.active, true);
await putSnooze("active", true);
assert.equal((await json(snoozeApi)).endsAt, snoozeBefore.endsAt);
const snoozePlugins = await json(`${signalkUrl}/skServer/plugins`);
await json(`${signalkUrl}/skServer/plugins/signalk-alert-center/config`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    ...snoozePlugins.find((item) => item.id === "signalk-alert-center").data,
    configuration: {
      ...snoozePlugins.find((item) => item.id === "signalk-alert-center").data
        .configuration,
      snooze: { onlyWhenAnchoredOrMoored: true },
    },
  }),
});
await eventually(
  () => json(snoozeApi),
  (value) => value.active && value.endsAt === snoozeBefore.endsAt,
  "snooze persisted across plugin restart",
);
await eventually(
  () => json(`${signalkUrl}/plugins/signalk-alert-center/status`),
  (status) =>
    status.snooze?.active &&
    status.snooze?.bypassed &&
    status.snooze?.bypassReason === "navigation_state_unavailable",
  "missing navigation.state did not safely bypass snooze",
);
const bypassedTest = await fetch(
  `${signalkUrl}/plugins/signalk-alert-center/notifiers/${encodeURIComponent("Acceptance ntfy")}/test`,
  {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "send" }),
  },
);
assert.equal(bypassedTest.status, 200);
await json(`${signalkUrl}/plugins/signalk-test-fixture/reading`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ path: "navigation.state", value: "anchored" }),
});
await eventually(
  () => json(`${signalkUrl}/plugins/signalk-alert-center/status`),
  (status) =>
    status.snooze?.effective &&
    status.snooze?.navigationState?.value === "anchored",
  "anchored navigation.state did not make snooze effective",
);
const snoozedTest = await fetch(
  `${signalkUrl}/plugins/signalk-alert-center/notifiers/${encodeURIComponent("Acceptance ntfy")}/test`,
  {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "send" }),
  },
);
assert.equal(snoozedTest.status, 409);
await json(`${signalkUrl}/plugins/signalk-test-fixture/reading`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ path: "navigation.state", value: "sailing" }),
});
await eventually(
  () => json(`${signalkUrl}/plugins/signalk-alert-center/status`),
  (status) =>
    status.snooze?.bypassed &&
    status.snooze?.navigationState?.value === "sailing",
  "underway navigation.state did not bypass snooze",
);
await putSnooze("active", false);
assert.equal((await json(snoozeApi)).active, false);
await json(snoozeApi, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ durationSeconds: 1 }),
});
await eventually(
  () => json(snoozeApi),
  (value) => !value.active,
  "automatic snooze expiry",
);

// Per-service quiet hours: hold warnings, allow emergencies, and suppress clears.
const quietApi = `${signalkUrl}/plugins/signalk-alert-center`;
const quietPlugins = await json(`${signalkUrl}/skServer/plugins`);
const quietPlugin = quietPlugins.find(
  (item) => item.id === "signalk-alert-center",
);
const clockTime = (offset) =>
  new Date(Date.now() + offset * 60000).toISOString().slice(11, 16);
const quietSettings = {
  enabled: true,
  start: clockTime(-5),
  end: clockTime(120),
  timeZone: "UTC",
  minimumSeverity: "emergency",
};
const quietConfig = {
  ...quietPlugin.data.configuration,
  notifiers: quietPlugin.data.configuration.notifiers.map((service) => ({
    ...service,
    quietHours: quietSettings,
  })),
};
const saveQuietConfig = (configuration) =>
  json(`${signalkUrl}/skServer/plugins/signalk-alert-center/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...quietPlugin.data, configuration }),
  });
await saveQuietConfig(quietConfig);
await eventually(
  () => json(`${quietApi}/status`),
  (status) => status.services.some((service) => service.quietHours?.active),
  "quiet-hours status",
);
await json(
  `${quietApi}/definitions/${encodeURIComponent(convertedDefinition)}/policy`,
  {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      notifierIds: ["Acceptance ntfy"],
      minimumSeverity: "normal",
      activationDelaySeconds: 0,
    }),
  },
);
const quietRaise = (source, state) =>
  json(`${signalkUrl}/plugins/signalk-test-fixture/raise`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source, state, message: source }),
  });
await quietRaise("quiet.clear", "warn");
await quietRaise("quiet.active", "warn");
await quietRaise("quiet.escalation", "warn");
await quietRaise("quiet.emergency", "emergency");
await eventually(
  () => json(`${quietApi}/deliveries?limit=100`),
  (page) => page.items.filter((d) => d.state === "paused").length >= 3,
  "quiet warning deliveries paused",
);
await quietRaise("quiet.escalation", "emergency");
await eventually(
  () => json(`${mockUrl}/requests`),
  (requests) =>
    requests.some((request) => request.body.includes("quiet.escalation")),
  "escalation releases the current delivery once",
);
await eventually(
  () => json(`${mockUrl}/requests`),
  (requests) =>
    requests.some((request) => request.body.includes("quiet.emergency")),
  "emergency bypasses quiet hours",
);
await json(`${signalkUrl}/plugins/signalk-test-fixture/clear`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ source: "quiet.clear" }),
});
await eventually(
  () => json(`${quietApi}/occurrences?source=quiet.clear`),
  (page) => page.items[0]?.state === "cleared",
  "quiet alert clear persisted",
);
await putQuietHoursEnabled(false);
await eventually(
  () => json(`${quietApi}/status`),
  (status) =>
    status.quietHours?.enabled === false &&
    status.services.some((service) => service.quietHours?.suspended),
  "quiet-hours override status",
);
await eventually(
  () => json(`${mockUrl}/requests`),
  (requests) =>
    requests.some((request) => request.body.includes("quiet.active")),
  "active warning resumes when quiet hours ends",
);
const quietRequests = await json(`${mockUrl}/requests`);
assert.equal(
  quietRequests.filter((request) => request.body.includes("quiet.clear"))
    .length,
  0,
);
assert.equal(
  quietRequests.filter((request) => request.body.includes("quiet.active"))
    .length,
  1,
);
assert.equal(
  quietRequests.filter((request) => request.body.includes("quiet.escalation"))
    .length,
  1,
);
await putQuietHoursEnabled(true);

// Ignored paths stay out of the durable catalog across live ingestion and restart.
const ignoredApi = `${signalkUrl}/plugins/signalk-alert-center`;
const ignoredPlugin = (await json(`${signalkUrl}/skServer/plugins`)).find(
  (plugin) => plugin.id === "signalk-alert-center",
);
const ignoredConfigUrl = `${signalkUrl}/skServer/plugins/signalk-alert-center/config`;
const saveIgnoredConfig = (configuration) =>
  json(ignoredConfigUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...ignoredPlugin.data, configuration }),
  });
const raiseIgnoredFixture = (path) =>
  json(`${signalkUrl}/plugins/signalk-test-fixture/raise`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      path,
      source: "ignored-paths.acceptance",
      message: path,
    }),
  });
const collisionPath =
  "notifications.navigation.closestApproach.urn:mrn:imo:mmsi:244954000";
const coursePaths = [
  "notifications.navigation.course.arrivalCircleEntered",
  "notifications.navigation.course.perpendicularPassed",
];
const defaultIgnoredPaths = [
  collisionPath,
  ...coursePaths,
  "notifications.security.accessRequest.a",
  "notifications.security.accessRequest.client.request-id",
];
const otherCoursePath = "notifications.navigation.course.offCourse";
const customIgnoredPath = "notifications.test.ignored.radar.bridge.1";
const allowedPath = "notifications.test.allowed.voltage";
try {
  const { ignoredPaths: _removed, ...defaultConfig } =
    ignoredPlugin.data.configuration;
  await saveIgnoredConfig(defaultConfig);
  await eventually(
    () => json(`${ignoredApi}/status`),
    (status) => status.reconciliation.state === "complete",
    "default ignore startup",
  );
  for (const path of defaultIgnoredPaths) await raiseIgnoredFixture(path);
  await raiseIgnoredFixture(otherCoursePath);
  await raiseIgnoredFixture(allowedPath);
  await eventually(
    () => json(`${ignoredApi}/occurrences?source=ignored-paths.acceptance`),
    (page) =>
      [allowedPath, otherCoursePath].every((path) =>
        page.items.some((item) => item.path === path),
      ),
    "allowed notification persisted",
  );
  // Reconcile the same ignored paths from the server snapshot after restart.
  await saveIgnoredConfig(defaultConfig);
  await eventually(
    () => json(`${ignoredApi}/status`),
    (status) => status.reconciliation.state === "complete",
    "default ignored snapshot reconciliation",
  );
  for (const path of defaultIgnoredPaths)
    assert.equal(
      (
        await fetch(
          `${ignoredApi}/definitions/${encodeURIComponent(`path:${path}`)}`,
        )
      ).status,
      404,
    );
  const defaultOccurrences = await json(
    `${ignoredApi}/occurrences?source=ignored-paths.acceptance`,
  );
  assert.equal(
    defaultOccurrences.items.some((item) =>
      defaultIgnoredPaths.includes(item.path),
    ),
    false,
  );

  const customConfig = {
    ...defaultConfig,
    ignoredPaths: ["navigation.closestApproach.*", "test.ignored.*"],
  };
  await saveIgnoredConfig(customConfig);
  await eventually(
    () => json(`${ignoredApi}/status`),
    (status) => status.reconciliation.state === "complete",
    "custom ignore startup",
  );
  await eventually(
    () => json(`${ignoredApi}/occurrences?source=ignored-paths.acceptance`),
    (page) =>
      coursePaths.every((path) =>
        page.items.some((item) => item.path === path),
      ),
    "explicit collision-only list resumes waypoint snapshot ingestion",
  );
  await raiseIgnoredFixture(customIgnoredPath);
  await raiseIgnoredFixture(`${allowedPath}.second`);
  await eventually(
    () => json(`${ignoredApi}/occurrences?source=ignored-paths.acceptance`),
    (page) => page.items.some((item) => item.path === `${allowedPath}.second`),
    "custom ignore barrier",
  );
  // Both ignored notifications now exist in Signal K's snapshot.
  await saveIgnoredConfig(customConfig);
  await eventually(
    () => json(`${ignoredApi}/status`),
    (status) => status.reconciliation.state === "complete",
    "ignored snapshot reconciliation",
  );
  for (const path of [collisionPath, customIgnoredPath])
    assert.equal(
      (
        await fetch(
          `${ignoredApi}/definitions/${encodeURIComponent(`path:${path}`)}`,
        )
      ).status,
      404,
    );
  const occurrences = await json(
    `${ignoredApi}/occurrences?source=ignored-paths.acceptance`,
  );
  assert.equal(
    occurrences.items.some((item) =>
      [collisionPath, customIgnoredPath].includes(item.path),
    ),
    false,
  );

  await saveIgnoredConfig({ ...defaultConfig, ignoredPaths: [] });
  await eventually(
    () => json(`${ignoredApi}/occurrences?source=ignored-paths.acceptance`),
    (page) =>
      page.items.some((item) => item.path === collisionPath) &&
      page.items.some((item) => item.path === customIgnoredPath),
    "empty list resumes snapshot ingestion",
  );
} finally {
  await saveIgnoredConfig(ignoredPlugin.data.configuration);
}

// Native notification methods changed in 2.38.0. Keep the older-server lane,
// while exercising the real manager (not a fabricated delta) on newer servers.

const [serverMajor, serverMinor] = String(
  serverDiscovery.server?.version ?? "0.0",
)
  .split(".")
  .map(Number);
if (serverMajor > 2 || (serverMajor === 2 && serverMinor >= 38)) {
  const api = `${signalkUrl}/plugins/signalk-alert-center`;
  const notifications = `${signalkUrl}/signalk/v2/api/notifications`;
  const path = "notifications.electrical.stateLifecycle";
  await eventually(
    () => json(`${api}/status`),
    (status) => status.reconciliation.state === "complete",
    "state lifecycle startup",
  );
  const write = (method, body) => ({
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raised = await json(
    notifications,
    write("POST", {
      path,
      state: "warn",
      message: "Battery warning",
    }),
  );
  const page = await eventually(
    () => json(`${api}/occurrences?path=${encodeURIComponent(path)}`),
    (page) => page.items.some((item) => item.notificationId === raised.id),
    "native lifecycle occurrence",
  );
  const occurrence = page.items.find(
    (item) => item.notificationId === raised.id,
  );
  const load = () => json(`${api}/occurrences/${occurrence.id}`);
  for (const [action, nextState] of [
    ["silence", "alarm"],
    ["acknowledge", "warn"],
  ]) {
    await json(`${api}/occurrences/${occurrence.id}/${action}`, write("POST"));
    const field = action === "silence" ? "silencedAt" : "acknowledgedAt";
    const annotated = await eventually(
      load,
      (item) => item[field],
      `${action} timestamp`,
    );
    await json(
      `${notifications}/${raised.id}`,
      write("PUT", {
        message: "Battery reading changed",
        location: "Engine room",
      }),
    );
    const sameState = await eventually(
      load,
      (item) => item.message === "Battery reading changed",
      "native message update",
    );
    assert.equal(sameState[field], annotated[field]);
    const quiet = await json(`${notifications}/${raised.id}`);
    assert.equal(quiet.value.method.includes("sound"), false);
    await json(
      `${notifications}/${raised.id}`,
      write("PUT", { state: nextState }),
    );
    const changed = await eventually(
      load,
      (item) =>
        item.currentSeverity === nextState &&
        !item.acknowledgedAt &&
        !item.silencedAt,
      "state change resets local actions",
    );
    assert.equal(changed.id, occurrence.id);
    const audible = await json(`${notifications}/${raised.id}`);
    assert.deepEqual(audible.value.method, ["visual", "sound"]);
  }
  await json(`${notifications}/${raised.id}`, write("DELETE"));
  await eventually(
    load,
    (item) => item.currentState === "cleared",
    "native clear retains occurrence",
  );
}

// These boundaries and generated messages intentionally differ before 2.38.
const [major, minor] = serverDiscovery.server.version.split(".").map(Number);
if (major > 2 || (major === 2 && minor >= 38)) {
  const sensor = "environment.inside.zoneAcceptance.temperature";
  const path = `notifications.${sensor}`;
  const api = `${signalkUrl}/plugins/signalk-alert-center`;
  const fixture = `${signalkUrl}/plugins/signalk-test-fixture`;
  const post = (route, body) =>
    json(`${fixture}/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const occurrences = () =>
    json(`${api}/occurrences?path=${encodeURIComponent(path)}`);
  await post("reading", { path: sensor, value: 20 });
  await post("zones", {
    path: sensor,
    displayName: "Acceptance sensor",
    units: "K",
    zones: [
      { lower: 0, upper: 10, state: "warn" },
      { lower: 10, upper: 10, state: "alarm" },
    ],
  });
  await post("reading", { path: sensor, value: 10 });
  const atBoundary = await eventually(
    occurrences,
    (page) =>
      page.items.some(
        (item) =>
          item.path === path &&
          item.state === "active" &&
          item.currentSeverity === "alarm",
      ),
    "single-value zone wins at touching boundary",
  );
  const occurrence = atBoundary.items.find(
    (item) => item.path === path && item.state === "active",
  );
  await eventually(
    () =>
      json(`${api}/definitions/${encodeURIComponent(occurrence.definitionId)}`),
    (item) => item.metadata?.zones?.length === 2,
    "zone thresholds were discovered before removal",
  );
  assert.equal(occurrence.message, "Acceptance sensor at 10");
  assert.equal(occurrence.messageSample?.value, 10);
  assert.deepEqual(occurrence.messageSample?.condition, {
    path: sensor,
    state: "alarm",
    messageType: "default",
    lower: 10,
    upper: 10,
  });
  await post("zones", {
    path: sensor,
    displayName: "Acceptance sensor",
    units: "K",
    zones: null,
  });
  await eventually(
    occurrences,
    (page) =>
      page.items.some(
        (item) => item.id === occurrence.id && item.state === "cleared",
      ),
    "zone removal clears occurrence",
  );
  await post("reading", { path: sensor, value: 20 });
  await post("reading", { path: sensor, value: 10 });
  await new Promise((resolve) => setTimeout(resolve, 1250));
  assert.equal(
    (await occurrences()).items.some(
      (item) => item.path === path && item.state === "active",
    ),
    false,
  );
  await eventually(
    () => json(`${api}/definitions?limit=100`),
    (page) =>
      page.items.some(
        (item) =>
          item.id === occurrence.definitionId &&
          item.metadata?.zones?.length === 0,
      ),
    "removed thresholds leave history but not current badges",
  );
  await post("zones", {
    path: sensor,
    displayName: "Acceptance sensor",
    units: "K",
    zones: [{ lower: 0, upper: 10, state: "warn" }],
  });
  await post("reading", { path: sensor, value: 20 });
  await post("reading", { path: sensor, value: 10 });
  await eventually(
    occurrences,
    (page) =>
      page.items.some(
        (item) =>
          item.path === path &&
          item.state === "active" &&
          item.currentSeverity === "warn",
      ),
    "otherwise unmatched upper boundary belongs to zone",
  );
  await post("zones", { path: sensor, zones: null });
}
console.log("Docker acceptance smoke test passed");
