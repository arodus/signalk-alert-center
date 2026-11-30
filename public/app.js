const apiBase = "/plugins/signalk-alert-center";
const severityOrder = ["normal", "alert", "warn", "alarm", "emergency"];
const state = {
  definitions: [],
  occurrences: [],
  activeDefinitionIds: new Set(),
  notifiers: [],
  deliveries: [],
  alertHistory: [],
  historyLoaded: false,
  deliveryCursor: undefined,
  alertHistoryCursor: undefined,
  eventCursor: undefined,
  deliveryAttemptCursor: undefined,
  deliveryAttempts: [],
  selectedOccurrence: undefined,
  selectedDefinition: undefined,
  drawerRevision: 0,
  followDefinition: false,
  selectedDelivery: undefined,
  loading: false,
  view: undefined,
  filterRevision: 0,
  historyRequest: 0,
  deliveryRequest: 0,
  statusRequest: 0,
  summaryRequest: 0,
  reloadQueued: false,
  policyDefaults: undefined,
  policyHiddenOverrides: [],
  notifierTestResults: new Map(),
  notifierTestsInFlight: new Set(),
  lastStatus: undefined,
  lastSummary: undefined,
  authenticated: false,
};
const $ = (selector) => document.querySelector(selector);
const elements = {
  activeCount: $("#active-count"),
  definitionCount: $("#definition-count"),
  pendingCount: $("#pending-count"),
  connectivityNote: $("#connectivity-note"),
  healthState: $("#health-state"),
  diagnostics: $("#diagnostics-list"),
  notifierTests: $("#notifier-tests"),
  definitions: $("#definition-list"),
  deliveries: $("#delivery-list"),
  alertHistory: $("#alert-history-list"),
  moreDeliveries: $("#deliveries-more"),
  moreAlertHistory: $("#alert-history-more"),
  deliveryTabCount: $("#delivery-tab-count"),
  updated: $("#updated"),
  error: $("#error"),
  login: $("#login"),
  drawer: $("#detail-drawer"),
  backdrop: $("#drawer-backdrop"),
  drawerTitle: $("#drawer-title"),
  drawerBody: $("#drawer-body"),
  drawerResult: $("#drawer-result"),
  events: $("#event-list"),
  moreEvents: $("#events-more"),
  policyDialog: $("#policy-dialog"),
  policyResult: $("#policy-result"),
  deliveryDialog: $("#delivery-dialog"),
  deliveryDialogTitle: $("#delivery-dialog-title"),
  deliveryDialogBody: $("#delivery-dialog-body"),
  deliveryDialogResult: $("#delivery-dialog-result"),
  deliveryBulkResult: $("#delivery-bulk-result"),
  deliveryAttempts: $("#delivery-attempt-list"),
  moreDeliveryAttempts: $("#delivery-attempts-more"),
  deliveryRetry: $("#delivery-retry"),
  deliveryDelete: $("#delivery-delete"),
};

const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>'"]/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[
        character
      ],
  );
const formatDate = (value) =>
  value
    ? new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(value))
    : "—";
const pageItems = (value) =>
  Array.isArray(value) ? value : (value?.items ?? []);
const mergeById = (...collections) => [
  ...new Map(collections.flat().map((item) => [item.id, item])).values(),
];
const policyFieldNames = {
  minimumSeverity: "lowest severity sent",
  activationDelaySeconds: "wait before sending",
  connectivity: "internet connection behavior",
  notifierIds: "notification services",
  soundEnabled: "notification sound",
  soundId: "custom sound",
  speechEnabled: "spoken alert",
  speechMinimumSeverity: "lowest severity spoken",
  speechTemplate: "spoken alert text",
  speechAnnounceClear: "clear announcement",
};

async function loadAccess() {
  let access = "readonly";
  let authenticated = false;
  try {
    const response = await fetch("/loginStatus", {
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const login = await response.json();
      authenticated = login.status === "loggedIn";
      if (login.authenticationRequired === false) access = "admin";
      else if (
        login.status === "loggedIn" &&
        ["admin", "readwrite"].includes(login.userLevel)
      )
        access = login.userLevel;
    }
  } catch {
    // Keep browsing available, but never infer write access from a failed lookup.
  }
  state.authenticated = authenticated;
  document.documentElement.dataset.access = access;
  if (access !== "admin") {
    elements.policyDialog.close();
    $("#snooze-dialog").close();
  }
}

async function api(path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    ...options,
  });
  const payload = await response.json().catch(() => undefined);
  if (response.status === 401 || response.status === 403) {
    await loadAccess();
    if (response.status === 401 && !state.authenticated) {
      elements.login.hidden = false;
      throw new Error("Sign in to Signal K to view or change alerts.");
    }
    throw new Error(
      payload?.error?.message ??
        "Your Signal K account does not have permission to perform this action. Ask a Signal K administrator for access.",
    );
  }
  if (!response.ok)
    throw new Error(
      payload?.error?.message ?? `Request failed (${response.status})`,
    );
  return payload;
}
async function allPages(path) {
  const items = [];
  const [pathname, query] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("limit", "100");
  let cursor;
  do {
    if (cursor) params.set("cursor", cursor);
    const page = await api(`${pathname}?${params}`);
    items.push(...pageItems(page));
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}
function showError(error) {
  elements.error.textContent =
    error instanceof Error
      ? error.message
      : "The request could not be completed.";
  elements.error.hidden = false;
}
function renderDiagnostics(status) {
  const health = status.health?.state ?? "fault";
  elements.healthState.textContent = health;
  elements.healthState.className = `health-pill ${health}`;
  const reconciliation = status.reconciliation ?? {};
  const ingestion = status.ingestion ?? {};
  const runtime = status.runtime ?? {};
  const scheduler = status.scheduler ?? {};
  const database = status.database ?? {};
  const connectivity = status.connectivity ?? {};
  const internetAvailability =
    connectivity.internetAvailability?.state ?? "unknown";
  const reasons = status.health?.reasons ?? [];
  const services = status.services ?? [];
  renderNotifierTests(services);
  const items = [
    [
      "Global snooze",
      `${status.snooze?.active ? `Until ${formatDate(status.snooze.endsAt)}${status.snooze.bypassed ? " · BYPASSED" : ""}` : "Off"}${status.snooze?.cleanupError ? ` · ${status.snooze.cleanupError}` : ""}`,
    ],
    [
      "Snooze navigation guard",
      status.snooze?.guardEnabled
        ? `${status.snooze.navigationState?.value ?? "State unavailable"}${status.snooze.navigationState?.updatedAt ? ` · updated ${formatDate(status.snooze.navigationState.updatedAt)}` : ""}`
        : "Disabled",
    ],
    [
      "Quiet hours schedules",
      status.quietHours?.enabled === false
        ? "Disabled by Signal K control"
        : "Enabled",
    ],
    [
      "Last suppression event",
      status.suppressionEvents?.[0]
        ? `${status.suppressionEvents[0].event} · ${formatDate(status.suppressionEvents[0].at)}`
        : "None",
    ],
    [
      "Startup reconciliation",
      `${reconciliation.state ?? "unknown"}${reconciliation.durationMs === undefined ? "" : ` · ${reconciliation.durationMs} ms`} · ${reconciliation.snapshotEntries ?? 0} snapshot / ${reconciliation.queuedEntries ?? 0} queued`,
    ],
    [
      "Delivery scheduler",
      `${scheduler.running ? "Running" : "Idle"} · ${scheduler.activeRequests ?? 0} active requests${scheduler.oldestRequestStartedAt ? ` · oldest started ${formatDate(scheduler.oldestRequestStartedAt)}` : ""} · last completed ${formatDate(scheduler.lastRunCompletedAt)}${scheduler.lastError ? ` · ${scheduler.lastError}` : ""}`,
    ],
    [
      "Notification ingestion",
      `${ingestion.depth ?? 0}/${ingestion.limit ?? 0} queued · high-water ${ingestion.highWaterMark ?? 0} · ${ingestion.received ?? 0} received / ${ingestion.processed ?? 0} processed / ${ingestion.coalesced ?? 0} coalesced / ${ingestion.rejected ?? 0} rejected`,
    ],
    [
      "Runtime lifecycle",
      `Generation ${runtime.generation ?? 0} · ${runtime.changeListeners ?? 0} dashboard streams · ${runtime.startCount ?? 0} starts / ${runtime.stopCount ?? 0} stops`,
    ],
    [
      "Pending work",
      `${status.alerts?.pendingDelivery ?? 0} deliveries · oldest due ${formatDate(database.oldestDueDeliveryAt)} · ${database.overdueActivationCount ?? 0} overdue activations`,
    ],
    [
      "Database",
      `${database.healthy ? "Healthy" : "Fault"} · schema ${database.schemaVersion ?? "—"}/${database.expectedSchemaVersion ?? "—"}${database.error ? ` · ${database.error}` : ""}`,
    ],
    [
      "Connectivity",
      `${connectivity.state ?? "OFF"} · Internet ${internetAvailability} from network.internet.state${connectivity.internetAvailability?.source ? ` (${connectivity.internetAvailability.source})` : ""}${connectivity.internetAvailability?.lastUpdatedAt ? ` · state updated ${formatDate(connectivity.internetAvailability.lastUpdatedAt)}` : ""} · ${connectivity.ownedByPlugin ? "plugin-owned" : "not plugin-owned"} · last transition ${formatDate(connectivity.lastTransitionAt)} · ${connectivity.pendingWakeCount ?? 0} pending wake${connectivity.lastInternetCheckAt ? ` · state check ${connectivity.lastInternetAvailable ? "available" : "unavailable"} ${formatDate(connectivity.lastInternetCheckAt)}` : ""}${connectivity.lastError ? ` · ${connectivity.lastError}` : ""}`,
    ],
    ...services.map((service) => [
      `Service: ${service.name}`,
      `${service.enabled ? "Enabled" : "Disabled"} · ${service.requiresInternet ? "Internet required" : "Available offline"}${service.quietHours?.enabled ? ` · Quiet hours ${service.quietHours.suspended ? "overridden by Signal K control" : service.quietHours.active ? `active: ${service.quietHours.minimumSeverity} and above` : "scheduled"} (${service.quietHours.timeZone})${service.quietHours.suspended ? "" : ` · next change ${formatDate(service.quietHours.nextChangeAt)}`}` : ""} · ${service.pendingCount} pending · last success ${formatDate(service.lastSuccessAt)} · last failure ${formatDate(service.lastFailureAt)}${service.lastFailureCode ? ` (${service.lastFailureCode})` : ""}`,
    ]),
  ];
  if (reasons.length) items.unshift(["Health reason", reasons.join(" · ")]);
  elements.diagnostics.innerHTML = items
    .map(
      ([label, value]) =>
        `<div class="diagnostic-item"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(value)}</span></div>`,
    )
    .join("");
}
function renderNotifierTests(services) {
  if (!services.length) {
    elements.notifierTests.innerHTML =
      '<p class="empty">No notification services are configured.</p>';
    return;
  }
  elements.notifierTests.innerHTML = services
    .map((service) => {
      const id = String(service.id ?? service.name);
      const inFlight = state.notifierTestsInFlight.has(id);
      const result = state.notifierTestResults.get(id);
      const disabled =
        service.enabled === false ||
        inFlight ||
        state.lastStatus?.snooze?.active ||
        (service.quietHours?.active &&
          service.quietHours.minimumSeverity !== "normal");
      const buttons =
        service.type === "pagerduty"
          ? `<button class="button button-primary button-small" type="button" data-test-notifier="${escapeHtml(id)}" data-test-operation="send" ${disabled ? "disabled" : ""}>${inFlight ? "Testing…" : "Test alert"}</button><button class="button button-quiet button-small" type="button" data-test-notifier="${escapeHtml(id)}" data-test-operation="resolve" ${disabled ? "disabled" : ""}>Test resolve</button>`
          : `<button class="button button-primary button-small" type="button" data-test-notifier="${escapeHtml(id)}" data-test-operation="send" ${disabled ? "disabled" : ""}>${inFlight ? "Testing…" : "Send test notification"}</button>`;
      const outcome = result
        ? `<p class="service-test-result ${escapeHtml(result.status)}" role="status">${escapeHtml(result.message)}${result.technicalDetail ? ` <small>${escapeHtml(result.technicalDetail)}</small>` : ""}</p>`
        : `<p class="service-test-result" role="status">${service.enabled === false ? "Enable and save this service before testing it." : "Not tested in this session."}</p>`;
      const quiet = service.quietHours?.enabled
        ? `<p class="service-quiet-hours">Quiet hours ${service.quietHours.suspended ? "overridden by Signal K control" : service.quietHours.active ? `active · ${escapeHtml(service.quietHours.minimumSeverity)} and above` : "scheduled"} · ${escapeHtml(service.quietHours.timeZone)}${service.quietHours.suspended ? "" : ` · next change ${escapeHtml(formatDate(service.quietHours.nextChangeAt))}`}</p>`
        : "";
      return `<article class="service-test-card"><div><strong>${escapeHtml(service.name ?? id)}</strong><span>${escapeHtml(service.type ?? "unknown")} · ${service.enabled === false ? "disabled" : "enabled"} · ${service.requiresInternet ? "Internet required" : "available offline"}</span></div><div class="service-test-actions">${buttons}</div>${quiet}${outcome}</article>`;
    })
    .join("");
}

async function runNotifierTest(button) {
  const id = button.dataset.testNotifier;
  const operation = button.dataset.testOperation ?? "send";
  if (!id || state.notifierTestsInFlight.has(id)) return;
  state.notifierTestsInFlight.add(id);
  state.notifierTestResults.delete(id);
  renderNotifierTests(state.lastStatus?.services ?? []);
  try {
    const result = await api(`/notifiers/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({ operation }),
    });
    state.notifierTestResults.set(id, result);
  } catch (error) {
    state.notifierTestResults.set(id, {
      status: "error",
      message: error instanceof Error ? error.message : "The test failed.",
    });
  } finally {
    state.notifierTestsInFlight.delete(id);
    renderNotifierTests(state.lastStatus?.services ?? []);
  }
}
function definitionFor(occurrence) {
  return state.definitions.find(
    (definition) => definition.id === occurrence.definitionId,
  );
}
function alertName(definition) {
  const name = definition.name ?? definition.pathPattern;
  if (name !== definition.pathPattern) return name;
  return name
    .replace(/^(notifications|alerts)\./, "")
    .split(".")
    .map((part) => part.replace(/([a-z])([A-Z])/g, "$1 $2"))
    .join(" › ");
}
function definitionOrigin(sourceType) {
  if (sourceType === "rule") return "Alert Rules";
  return (
    {
      zone: "Signal K threshold",
      recognized: "Discovered path",
    }[sourceType] ?? String(sourceType ?? "Definition").replaceAll("_", " ")
  );
}
function sourceName(sourceKey, source) {
  if (source) return source;
  const separator = String(sourceKey ?? "").indexOf("@");
  return separator >= 0 ? sourceKey.slice(separator + 1) : "Signal K";
}

function definitionZones(definition) {
  return Array.isArray(definition?.metadata?.zones)
    ? definition.metadata.zones
    : [];
}
function formatZoneNumber(value) {
  return Number(value).toLocaleString(undefined, { maximumFractionDigits: 3 });
}
function formatZoneRange(zone, units) {
  const lower = Number.isFinite(zone.lower)
    ? formatZoneNumber(zone.lower)
    : undefined;
  const upper = Number.isFinite(zone.upper)
    ? formatZoneNumber(zone.upper)
    : undefined;
  const range =
    lower !== undefined && upper !== undefined
      ? `${lower}–${upper}`
      : lower !== undefined
        ? `≥ ${lower}`
        : upper !== undefined
          ? `≤ ${upper}`
          : "Any value";
  return `${range}${units ? ` ${units}` : ""}`;
}
function zoneBadges(definition) {
  return definitionZones(definition)
    .map((zone) => {
      const displayed = displayZone(zone, definition.metadata);
      return `<span class="zone-badge"><span class="zone-state ${escapeHtml(zone.state)}">${escapeHtml(zone.state)}</span>${escapeHtml(formatZoneRange(displayed.zone, displayed.units))}${zone.message ? ` · ${escapeHtml(zone.message)}` : ""}</span>`;
    })
    .join("");
}

const displayMetadata = new Map();
const liveZoneStates = new Map();
let zoneRenderFrame;
function updateZoneStates() {
  let changed = false;
  for (const definition of state.definitions) {
    if (!definitionZones(definition).length || definition.sourceType === "rule")
      continue;
    const status = liveZoneStatus(definition);
    const previous = liveZoneStates.get(definition.id);
    if (
      previous?.state !== status?.state ||
      previous?.origin !== status?.origin
    ) {
      if (status) liveZoneStates.set(definition.id, status);
      else liveZoneStates.delete(definition.id);
      changed = true;
    }
  }
  if (changed && !zoneRenderFrame)
    zoneRenderFrame = requestAnimationFrame(() => {
      zoneRenderFrame = undefined;
      renderDefinitions();
    });
}

function liveZoneStatus(definition) {
  const notification = liveValues.values.get(definition.pathPattern);
  const state = notification?.value?.state;
  if (!notification?.timedOut && severityOrder.includes(state))
    return { origin: "notification", state };
  if (!notification?.timedOut && notification?.value === null)
    return { origin: "notification", state: "inactive" };
  if (definition.reportedNormal || definition.reportedClear) return undefined;
  const reading = liveValues.values.get(
    definition.pathPattern.replace(/^notifications\./, ""),
  );
  if (reading?.timedOut || reading?.unavailable) return undefined;
  const zone = matchingZone(definitionZones(definition), reading?.value);
  if (zone === undefined) return undefined;
  return { origin: "reading", state: zone?.state ?? "normal" };
}
const liveValues = new AlertLiveValues(
  () => {
    updateZoneStates();
    renderLiveValues();
    AlertTheme.setSignalKMode(liveValues.values.get("environment.mode")?.value);
  },
  () => {
    elements.login.hidden = false;
  },
);
window.addEventListener("pagehide", () => liveValues.close());
liveValues.setPaths(["environment.mode"]);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) liveValues.connect();
});
function displayedCondition(item, live = false) {
  if (!item || item.coreAlert || item.sourceKey?.startsWith("core:")) return "";
  const definition = state.definitions.find(
    (entry) =>
      entry.id === item.definitionId || entry.pathPattern === item.path,
  );
  const metadata = {
    ...definition?.metadata,
    ...displayMetadata.get(definition?.pathPattern)?.metadata,
  };
  const path =
    item.messageSample?.condition?.path ??
    (item.path ?? definition?.pathPattern ?? "").replace(
      /^notifications\./,
      "",
    );
  const reading = live ? liveValues.values.get(path) : undefined;
  const value = live
    ? ((!reading?.timedOut && !reading?.unavailable ? reading?.value : NaN) ??
      NaN)
    : item.messageSample?.value;
  // Existing active alerts may predate receipt snapshots. Show only a live
  // association in that case; never backfill history from today's metadata.
  const sample = item.messageSample;
  const liveZone =
    live && !sample?.condition && !sample?.generatedZone
      ? selectZone(metadata.zones, value, item.currentSeverity)
      : undefined;
  const condition = formatAlertCondition(
    liveZone ? { condition: liveZone, units: metadata.units } : sample,
    metadata,
    value,
  );
  return condition
    ? `${condition}${live ? ` · ${reading?.timedOut ? "Stale" : Number.isFinite(value) ? "Live" : "Live value unavailable"}` : ""}`
    : "";
}
// Only receipt-time classification can hide a native default sentence.
// Current metadata must never reinterpret custom or historical messages.
function displayedMessage(item, message = item?.message) {
  return item?.messageSample?.condition?.messageType === "default" &&
    displayedCondition(item)
    ? ""
    : message;
}
function messageMarkup(item, message = item?.message) {
  const text = displayedMessage(item, message);
  return text ? `<p>${escapeHtml(text)}</p>` : "";
}
function conditionMarkup(item, live = false) {
  const condition = displayedCondition(item, live);
  return `<span class="cell-detail alert-condition"${condition ? "" : " hidden"}>${escapeHtml(condition)}</span>`;
}

function liveValueText(definition) {
  if (definition.sourceType === "rule") return "—";
  const path = definition.pathPattern.replace(/^notifications\./, "");
  const reading = liveValues.readingFor(
    path,
    definition.sourceType === "zone" || definitionZones(definition).length > 0,
  );
  if (!reading) return "—";
  if (reading.timedOut) return "Stale";
  if (reading.unavailable) return "Unavailable";
  if (!Number.isFinite(reading.value)) return String(reading.value);
  const metadata = {
    ...definition.metadata,
    ...displayMetadata.get(definition.pathPattern)?.metadata,
  };
  const displayed = displayZone({ lower: reading.value }, metadata);
  return `${formatZoneNumber(displayed.zone.lower)}${displayed.units ? ` ${displayed.units}` : ""}`;
}
function liveAgeText(definition) {
  if (definition.sourceType === "rule") return "—";
  const reading = liveValues.values.get(
    definition.pathPattern.replace(/^notifications\./, ""),
  );
  const at = Date.parse(reading?.timestamp);
  if (!Number.isFinite(at)) return "—";
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m`
      : seconds < 86400
        ? `${Math.floor(seconds / 3600)}h`
        : `${Math.floor(seconds / 86400)}d`;
}
function renderLiveValues() {
  for (const row of elements.definitions.querySelectorAll(
    "tr[data-definition-id]",
  )) {
    const definition = state.definitions.find(
      (item) => item.id === row.dataset.definitionId,
    );
    if (!definition) continue;
    row.querySelector(".live-value").textContent = liveValueText(definition);
    row.querySelector(".live-age").textContent = liveAgeText(definition);
    const summary = row.querySelector(".alert-summary");
    const occurrence = state.occurrences.find(
      (item) => item.id === summary.dataset.summaryOccurrence,
    );
    const condition = row.querySelector(".alert-condition");
    condition.textContent =
      !row.dataset.occurrenceId && liveZoneStates.has(definition.id)
        ? ""
        : displayedCondition(occurrence, Boolean(row.dataset.occurrenceId));
    condition.hidden = !condition.textContent;
  }
}
const liveAgeTimer = setInterval(() => {
  if (!document.hidden) renderLiveValues();
}, 1000);
window.addEventListener("pagehide", () => clearInterval(liveAgeTimer));

async function loadDisplayUnits(definition) {
  if (
    !definition ||
    definition.pathPattern.startsWith("alerts.") ||
    definition.sourceType === "rule"
  )
    return;
  const cached = displayMetadata.get(definition.pathPattern);
  if (cached && Date.now() - cached.at < 60_000) {
    definition.metadata = { ...definition.metadata, ...cached.metadata };
    return;
  }
  const path = definition.pathPattern.replace(/^notifications\./, "");
  try {
    const response = await fetch(
      `/signalk/v1/api/vessels/self/${path.split(".").map(encodeURIComponent).join("/")}/meta`,
      {
        credentials: "include",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (response.status === 401 || response.status === 403) {
      elements.login.hidden = false;
      return;
    }
    if (!response.ok) return;
    const metadata = await response.json();
    definition.metadata = {
      ...definition.metadata,
      units: metadata.units ?? definition.metadata?.units,
      displayUnits: metadata.displayUnits,
    };
    displayMetadata.set(definition.pathPattern, {
      // Cache only unit preferences; zone discovery may replace the definition.
      metadata: {
        units: definition.metadata.units,
        displayUnits: definition.metadata.displayUnits,
      },
      at: Date.now(),
    });
    return true;
  } catch {
    // Keep the detail usable when live metadata is unavailable.
  }
}
function occurrenceState(occurrence) {
  const core = occurrence?.coreAlert;
  if (!core) return occurrence?.state ?? "inactive";
  const labels = {
    unacknowledged: "Unacknowledged",
    acknowledged: "Acknowledged",
    "rtn-unacknowledged": "Ended · awaiting acknowledgment",
    normal:
      core.clearReason === "displaced"
        ? "Displaced · recovery not confirmed"
        : occurrence.coreResolutionConfirmed
          ? "Resolved"
          : "Removed · reason unconfirmed",
  };
  return `${labels[core.state] ?? core.state}${core.stale ? " · stale source" : ""}`;
}
function occurrenceActions(occurrence) {
  if (occurrence.state !== "active") return "";
  return [
    ["acknowledge", "Acknowledge", "Acknowledged", occurrence.acknowledgedAt],
    ["silence", "Silence", "Silenced", occurrence.silencedAt],
  ]
    .map(
      ([action, label, done, at]) =>
        `<button class="button button-quiet occurrence-action" data-required-access="readwrite" data-id="${escapeHtml(occurrence.id)}" data-action="${action}" type="button" ${at ? "disabled" : ""}>${at ? done : label}</button>`,
    )
    .join("");
}
function bindOccurrenceActions(root = elements.drawerBody) {
  root.querySelectorAll(".occurrence-action").forEach((button) =>
    button.addEventListener("click", async () => {
      button.disabled = true;
      await mutateOccurrence(button.dataset.id, button.dataset.action);
      if (button.isConnected) button.disabled = false;
    }),
  );
}

// SQLite lower() folds ASCII only. Keep local definition matching consistent.
function searchText(value = "") {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function renderDefinitions() {
  const showActive = $("#state-filter").value === "active";
  const showZonesActive = $("#state-filter").value === "zones-active";
  const severity = $("#unified-severity").value;
  const search = searchText($("#unified-search").value.trim());
  const historyFiltered = hasHistoryFilters();
  const visible = state.definitions
    .flatMap((definition) => {
      const occurrences = state.occurrences.filter(
        (occurrence) => occurrence.definitionId === definition.id,
      );
      const active = occurrences.filter(
        (occurrence) => occurrence.state === "active",
      );
      if (historyFiltered && occurrences.length === 0) return [];
      if (active.length)
        return active.map((occurrence) => ({
          definition,
          occurrence,
          latest: occurrence,
          active: true,
        }));
      return [
        {
          definition,
          liveZone: liveZoneStates.get(definition.id),
          occurrence: undefined,
          latest: occurrences[0],
          active: false,
        },
      ];
    })
    .filter(
      (entry) =>
        !showActive ||
        entry.active ||
        severityOrder.indexOf(definitionStatus(entry)) > 0,
    )
    .filter(
      ({ definition, active }) =>
        !showZonesActive || active || definitionZones(definition).length > 0,
    )
    .filter(
      (entry) =>
        !severity ||
        (historyFiltered
          ? entry.latest?.currentSeverity
          : definitionStatus(entry)) === severity,
    )
    .filter(
      ({ definition }) =>
        !search ||
        historyFiltered ||
        [
          definition.name,
          definition.pathPattern,
          definition.metadata?.rule?.slug,
        ].some((value) => searchText(value).includes(search)) ||
        state.occurrences.some(
          (occurrence) =>
            occurrence.definitionId === definition.id &&
            [
              occurrence.message,
              occurrence.location,
              occurrence.sourceKey,
              occurrence.source,
              occurrence.path,
            ].some((value) => searchText(value).includes(search)),
        ),
    )
    .sort(
      (left, right) =>
        Number(right.active) - Number(left.active) ||
        (left.active && right.active
          ? severityOrder.indexOf(right.latest?.currentSeverity) -
            severityOrder.indexOf(left.latest?.currentSeverity)
          : 0) ||
        Number(definitionZones(right.definition).length > 0) -
          Number(definitionZones(left.definition).length > 0) ||
        alertName(left.definition).localeCompare(alertName(right.definition)),
    );
  $("#list-summary").textContent =
    `${visible.length} shown · ${state.definitions.filter((item) => item.sourceType === "rule").length} rules · ${state.definitions.filter((item) => definitionZones(item).length > 0).length} configured zone paths · active first, then zones, then inactive`;
  elements.definitions.innerHTML = visible.length
    ? `<table class="data-table alert-table">
            <thead><tr><th>Alert</th><th>Value</th><th>Age</th><th>Last triggered</th><th>State</th><th data-required-access="readwrite"><span class="visually-hidden">Actions</span></th></tr></thead>
        <tbody>${visible
          .map((definition) => {
            const { definition: item, occurrence, active, latest } = definition;
            const hasHistory = Boolean(latest || item.fireCount);
            const alertSummary = [
              definition.liveZone ? undefined : displayedMessage(latest),
              item.ruleStatus,
              active && item.sourceType === "rule" ? latest.path : "",
              definitionZones(item).length
                ? `Configured zone · ${definitionZones(item).length} thresholds`
                : "",
            ]
              .filter(Boolean)
              .join(" · ");
            const status = definitionStatus(definition);
            const statusTitle =
              definition.liveZone?.origin === "notification"
                ? "Current Signal K notification"
                : definition.liveZone?.origin === "reading"
                  ? "Current reading evaluated against configured zones"
                  : active
                    ? latest.currentSeverity
                    : item.reportedNormal
                      ? "Signal K reports normal"
                      : definitionZones(item).length
                        ? status === "unknown"
                          ? "No current notification state confirmed"
                          : "No active occurrence"
                        : hasHistory
                          ? "No active alert has been recorded"
                          : "No alert has been recorded for this definition";
            return `<tr class="clickable-row" data-definition-id="${escapeHtml(item.id)}" ${occurrence ? `data-occurrence-id="${escapeHtml(occurrence.id)}"` : ""} tabindex="0" aria-label="Open ${escapeHtml(item.name ?? item.pathPattern)}">
            <td data-label="Alert"><strong class="cell-title" title="${escapeHtml(item.pathPattern)}">${escapeHtml(alertName(item))}</strong><span class="cell-detail compact-detail alert-summary" data-summary-occurrence="${escapeHtml(latest?.id ?? "")}" title="${escapeHtml(alertSummary)}">${escapeHtml(alertSummary)}</span>${conditionMarkup(definition.liveZone ? undefined : latest, active)}${latest?.location ? `<span class="cell-detail compact-detail alert-location">${escapeHtml(latest.location)}</span>` : ""}</td>
            <td data-label="Value" class="live-value">${escapeHtml(liveValueText(item))}</td>
            <td data-label="Age" class="live-age" title="Time since the sensor reading">${escapeHtml(liveAgeText(item))}</td>
            <td data-label="Last triggered" class="last-triggered-cell">${item.lastFiredAt ? `<time datetime="${escapeHtml(item.lastFiredAt)}">${escapeHtml(formatDate(item.lastFiredAt))}</time>` : '<span class="muted">Never</span>'}</td>
            <td data-label="State" class="alert-state-cell ${escapeHtml(latest?.coreAlert ? (active ? latest.currentSeverity : "inactive") : status)}" title="${escapeHtml(statusTitle)}">${escapeHtml(status)}</td>
            <td data-label="Actions" class="action-cell" data-required-access="readwrite"><div class="table-actions">${active ? occurrenceActions(occurrence) : ""}</div></td>
          </tr>`;
          })
          .join("")}</tbody></table>`
    : `<div class="empty"><strong>${search || severity ? "No matching alerts" : showActive ? "No active alerts to show" : "No known alerts yet"}</strong><p>${search || severity ? "Try another search or choose All severities." : showActive ? "Choose All alerts and zones to view inactive alerts and configured thresholds." : "Alerts appear when Signal K reports a notification or defines a zone threshold."}</p></div>`;
  document.querySelectorAll("[data-definition-id]").forEach((row) => {
    const open = () =>
      row.dataset.occurrenceId
        ? openOccurrence(row.dataset.occurrenceId, true)
        : openDefinition(row.dataset.definitionId);
    row.addEventListener("click", (event) => {
      if (!event.target.closest("button")) open();
    });
    row.addEventListener("keydown", (event) => {
      if (event.target !== row) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
  });
  bindOccurrenceActions(elements.definitions);
  syncDrawerDelivery();
}
function definitionStatus({ definition, active, latest, liveZone }) {
  if (active && latest?.coreAlert) return occurrenceState(latest);
  if (definition.sourceType === "rule")
    return definition.ruleStatus === "Rule disabled"
      ? "Disabled"
      : definition.ruleStatus === "Invalid rule"
        ? "Invalid rule"
        : latest
          ? "inactive"
          : "Never fired";
  if (latest?.coreAlert) return occurrenceState(latest);
  if (liveZone) return liveZone.state;
  return active
    ? latest.currentSeverity
    : definition.reportedNormal
      ? "normal"
      : !definition.reportedClear && definitionZones(definition).length
        ? "unknown"
        : "inactive";
}

function audioWasSkipped(item) {
  return (
    item.remoteId === "suppressed:method" ||
    item.remoteId === "suppressed:core-state"
  );
}
function renderSkipReason(item) {
  return audioWasSkipped(item)
    ? '<span class="cell-detail delivery-skip-reason">Audio disabled by Signal K</span>'
    : "";
}
function renderDeliveryStatus(item) {
  const state = audioWasSkipped(item) ? "skipped" : item.state;
  return `<span class="status-pill ${escapeHtml(state)}">${escapeHtml(deliveryStatus(item))}</span>${renderSkipReason(item)}`;
}
function deliveryStatus(item) {
  return audioWasSkipped(item)
    ? "Skipped"
    : String(item.state ?? item.outcome).replaceAll("_", " ");
}
function renderDeliveries(deliveries) {
  elements.deliveries.innerHTML = deliveries.length
    ? `<table class="data-table delivery-table">
        <thead><tr><th>Alert</th><th>Service</th><th>Status</th><th>Timing</th><th>Attempts</th></tr></thead>
        <tbody>${deliveries
          .map((delivery) => {
            const alert = delivery.alert ?? {};
            const service = delivery.service ?? {};
            const alertTitle = alert.path
              ? alertName({
                  name: alert.name ?? alert.path,
                  pathPattern: alert.path,
                })
              : "Unknown alert";
            const failed = ["failed_retryable", "failed_terminal"].includes(
              delivery.state,
            );
            const primaryTime = delivery.lastAttemptAt
              ? `Last attempt ${formatDate(delivery.lastAttemptAt)}`
              : `Queued ${formatDate(delivery.createdAt)}`;
            const outcomeTime = delivery.deliveredAt
              ? `${audioWasSkipped(delivery) ? "Skipped" : service.type === "wyoming" ? "Accepted" : "Delivered"} ${formatDate(delivery.deliveredAt)}`
              : delivery.state === "waiting_connectivity"
                ? "Waiting for Internet availability"
                : delivery.nextAttemptAt
                  ? `Next retry ${formatDate(delivery.nextAttemptAt)}`
                  : "No retry scheduled";
            const playback = (delivery.playback ?? [])
              .map(
                (item) =>
                  `${item.kind} ${String(item.state).replaceAll("_", " ")}`,
              )
              .join(" · ");
            return `<tr class="clickable-row delivery-row" data-delivery-id="${escapeHtml(delivery.id)}" tabindex="0" aria-label="Open delivery for ${escapeHtml(alertTitle)}">
              <td data-label="Alert"><strong class="cell-title">${escapeHtml(alertTitle)}</strong><span class="cell-detail">${escapeHtml(alert.path ?? "Occurrence unavailable")}${alert.occurrenceNumber ? ` · occurrence ${alert.occurrenceNumber}` : ""}</span></td>
              <td data-label="Service"><strong class="cell-title">${escapeHtml(service.name ?? delivery.transportInstanceId)}</strong><span class="cell-detail">${escapeHtml(service.type ?? "unknown service")} · ${escapeHtml(delivery.operation ?? "notify")}${delivery.cycle > 1 ? ` · repeat ${delivery.cycle - 1}` : ""}</span></td>
              <td data-label="Status">${renderDeliveryStatus(delivery)}${playback ? `<span class="cell-detail">Playback: ${escapeHtml(playback)}</span>` : ""}${delivery.lastErrorCode ? `<span class="cell-detail error-detail">${escapeHtml(delivery.lastErrorCode)}</span>` : ""}</td>
              <td data-label="Timing"><span class="cell-title">${escapeHtml(primaryTime)}</span><span class="cell-detail">${escapeHtml(outcomeTime)}</span>${delivery.lastErrorMessage ? `<span class="cell-detail compact-detail error-detail" title="${escapeHtml(delivery.lastErrorMessage)}">${escapeHtml(delivery.lastErrorMessage)}</span>` : ""}</td>
              <td data-label="Attempts"><span class="cell-title">${delivery.attemptCount ?? 0}</span>${failed ? '<span class="cell-detail" data-required-access="admin">Can retry or delete</span>' : ""}</td>
            </tr>`;
          })
          .join("")}</tbody></table>`
    : '<div class="empty"><strong>No deliveries found</strong><p>No deliveries match the current filters.</p></div>';
  elements.moreDeliveries.hidden = !state.deliveryCursor;
  document.querySelectorAll("[data-delivery-id]").forEach((row) => {
    const open = () => openDelivery(row.dataset.deliveryId);
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
  });
}

function renderPlaybackDetails(playbacks = []) {
  if (!playbacks.length) return "";
  return `<section class="playback-details"><h3>Wyoming playback</h3><p class="cell-detail">“Played” confirms completion reported by the satellite process; it cannot prove that the physical speaker was audible.</p>${playbacks
    .map((playback) => {
      const targets = Object.entries(playback.targets ?? {});
      return `<article class="playback-item"><div class="playback-heading"><strong>${escapeHtml(playback.kind === "sound" ? "Notification sound" : "Spoken alert")}</strong><span class="status-pill playback-${escapeHtml(playback.state)}">${escapeHtml(String(playback.state).replaceAll("_", " "))}</span></div><p class="cell-detail">Announcement ${escapeHtml(playback.announcementId)} · updated ${formatDate(playback.updatedAt)}</p>${
        targets.length
          ? `<dl class="playback-targets">${targets
              .map(
                ([satellite, target]) =>
                  `<div><dt>${escapeHtml(satellite)}</dt><dd><span class="status-pill playback-${escapeHtml(target.state)}">${escapeHtml(String(target.state).replaceAll("_", " "))}</span>${target.finishedAt || target.startedAt || target.queuedAt ? `<time>${formatDate(target.finishedAt ?? target.startedAt ?? target.queuedAt)}</time>` : ""}${target.error ? `<span class="error-detail">${escapeHtml(target.error)}</span>` : ""}</dd></div>`,
              )
              .join("")}</dl>`
          : '<p class="cell-detail">No per-satellite result was retained.</p>'
      }</article>`;
    })
    .join("")}</section>`;
}
function eventLabel(eventType) {
  return String(eventType ?? "updated").replaceAll("_", " ");
}
function eventLocation(event) {
  if (event.eventType === "location_changed")
    return `${event.payload?.from || "Not set"} → ${event.payload?.to || "Not set"}`;
  return event.location;
}
function renderAlertHistory() {
  elements.alertHistory.innerHTML = state.alertHistory.length
    ? `<table class="data-table alert-history-table">
        <thead><tr><th>Alert</th><th>Update</th><th>Severity</th><th>Time</th></tr></thead>
        <tbody>${state.alertHistory
          .map((event) => {
            const title = alertName({
              name: event.name ?? event.path,
              pathPattern: event.path,
            });
            const message =
              event.eventType === "severity_changed" && event.payload
                ? `${event.payload.from ?? "unknown"} → ${event.payload.to ?? event.severity}`
                : displayedMessage(
                    event,
                    event.eventType === "message_changed" &&
                      event.payload &&
                      !event.messageSample?.condition?.messageType
                      ? `${event.payload.from ?? "No message"} → ${event.payload.to ?? event.message ?? "No message"}`
                      : (event.messageSample?.message ?? event.message),
                  );
            return `<tr class="clickable-row alert-history-row" data-history-occurrence-id="${escapeHtml(event.alertId)}" tabindex="0" aria-label="Open occurrence ${event.occurrenceNumber} of ${escapeHtml(title)}">
              <td data-label="Alert"><strong class="cell-title">${escapeHtml(title)}</strong><span class="cell-detail compact-detail">Occurrence ${event.occurrenceNumber} · ${escapeHtml(event.path)}</span></td>
              <td data-label="Update"><strong class="cell-title history-event-type">${escapeHtml(eventLabel(event.eventType))}</strong>${eventLocation(event) ? `<span class="cell-detail compact-detail">Location: ${escapeHtml(eventLocation(event))}</span>` : ""}${message ? `<span class="cell-detail compact-detail">${escapeHtml(message)}</span>` : ""}${conditionMarkup(event)}</td>
              <td data-label="Severity"><span class="alert-severity ${escapeHtml(event.severity)}">${escapeHtml(event.severity)}</span></td>
              <td data-label="Time"><time>${formatDate(event.occurredAt)}</time><span class="cell-detail">${escapeHtml(sourceName(event.sourceKey, event.source))}</span></td>
            </tr>`;
          })
          .join("")}</tbody></table>`
    : '<div class="empty"><strong>No alert updates found</strong><p>Alert raises, changes, acknowledgements, silences, and clears appear here.</p></div>';
  elements.moreAlertHistory.hidden = !state.alertHistoryCursor;
  document.querySelectorAll("[data-history-occurrence-id]").forEach((row) => {
    const open = () => openOccurrence(row.dataset.historyOccurrenceId);
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
  });
}
function sharedFilterParams() {
  const params = new URLSearchParams();
  const search = $("#unified-search").value.trim();
  if (search) params.set("search", search);
  const severity = $("#unified-severity").value;
  if (severity) params.set("severity", severity);
  for (const [field, id] of [
    ["from", "unified-from"],
    ["to", "unified-to"],
  ]) {
    const value = $(`#${id}`).value;
    if (value) params.set(field, new Date(value).toISOString());
  }
  return params;
}

function occurrenceParams(cursor) {
  const params = sharedFilterParams();
  params.set("limit", "100");
  if (cursor) params.set("cursor", cursor);
  const stateValue = $("#state-filter").value;
  if (stateValue === "active" || stateValue === "cleared")
    params.set("state", stateValue);
  return params;
}

function alertHistoryParams(cursor) {
  const params = sharedFilterParams();
  params.set("limit", "50");
  if (cursor) params.set("cursor", cursor);
  for (const [field, id] of [
    ["definitionId", "history-definition-filter"],
    ["eventType", "history-event-filter"],
    ["state", "history-state-filter"],
  ]) {
    const value = $(`#${id}`).value;
    if (value) params.set(field, value);
  }
  return params;
}

function deliveryParams(cursor) {
  const params = sharedFilterParams();
  params.set("limit", "50");
  params.set("includeTotal", "false");
  if (cursor) params.set("cursor", cursor);
  const deliveryState = $("#delivery-state-filter").value;
  if (deliveryState) params.set("state", deliveryState);
  return params;
}

function hasHistoryFilters() {
  return (
    $("#state-filter").value === "cleared" ||
    Boolean($("#unified-from").value || $("#unified-to").value)
  );
}

function renderAlertHistoryDefinitionOptions() {
  const select = $("#history-definition-filter");
  const selected = select.value;
  const definitions = [...state.definitions].sort((left, right) =>
    alertName(left).localeCompare(alertName(right)),
  );
  select.innerHTML = `<option value="">All alerts</option>${definitions.map((definition) => `<option value="${escapeHtml(definition.id)}">${escapeHtml(alertName(definition))}</option>`).join("")}`;
  if (definitions.some((definition) => definition.id === selected))
    select.value = selected;
}

async function loadDeliveries(append = false) {
  const request = ++state.deliveryRequest;
  const revision = state.filterRevision;
  const filterKey = deliveryParams().toString();
  append &&= state.deliveryFilterKey === filterKey;
  const params = deliveryParams(append ? state.deliveryCursor : undefined);
  const page = await api(`/deliveries?${params}`);
  if (request !== state.deliveryRequest || revision !== state.filterRevision)
    return;
  state.deliveryFilterKey = filterKey;
  state.deliveries = append
    ? mergeById(state.deliveries, pageItems(page))
    : pageItems(page);
  state.deliveryCursor = page.nextCursor;
  renderDeliveries(state.deliveries);
}
async function loadAlertHistory(append = false, preserveLoadedHistory = false) {
  const request = ++state.historyRequest;
  const revision = state.filterRevision;
  const filterKey = alertHistoryParams().toString();
  append &&= state.historyFilterKey === filterKey;
  preserveLoadedHistory &&= state.historyFilterKey === filterKey;
  const page = await api(
    `/alert-history?${alertHistoryParams(append ? state.alertHistoryCursor : undefined)}`,
  );
  if (request !== state.historyRequest || revision !== state.filterRevision)
    return;
  state.historyFilterKey = filterKey;
  state.historyLoaded = true;
  const previousCursor = state.alertHistoryCursor;
  state.alertHistory = append
    ? mergeById(state.alertHistory, pageItems(page))
    : preserveLoadedHistory
      ? mergeById(pageItems(page), state.alertHistory)
      : pageItems(page);
  state.alertHistoryCursor =
    preserveLoadedHistory && previousCursor ? previousCursor : page.nextCursor;
  renderAlertHistory();
}
function loadVisibleView(preserveLoadedHistory = false) {
  if (state.view === "history")
    void loadAlertHistory(false, preserveLoadedHistory).catch(showError);
  if (state.view === "deliveries") void loadDeliveries().catch(showError);
  if (state.selectedDelivery) void refreshDeliveryDetail().catch(showError);
}
async function loadSummary() {
  const request = ++state.summaryRequest;
  const summary = await api("/summary");
  if (request !== state.summaryRequest) return;
  elements.pendingCount.textContent = summary.alerts?.pendingDelivery ?? "—";
  const undelivered = summary.alerts?.undeliveredDelivery;
  elements.deliveryTabCount.hidden = !Number.isInteger(undelivered);
  elements.deliveryTabCount.textContent = undelivered ?? "";
  elements.deliveryTabCount.title = `${undelivered ?? 0} undelivered deliveries, including failures`;
  elements.connectivityNote.textContent = summary.connectivity?.state
    ? `Internet ${summary.connectivity.internetAvailability?.state ?? "unknown"} · connectivity ${summary.connectivity.state.toLowerCase()}`
    : "Connectivity status unavailable";
  state.lastSummary = summary;
  state.lastStatus = { ...state.lastStatus, ...summary };
  if (state.lastStatus.services) renderNotifierTests(state.lastStatus.services);
  renderSnooze();
  renderQuietHoursOverride();
}
async function loadDiagnostics() {
  const request = ++state.statusRequest;
  const status = await api("/status");
  if (request !== state.statusRequest) return;
  // Keep the independently refreshed controls and badge count.
  state.lastStatus = { ...status, ...state.lastSummary };
  renderDiagnostics(status);
}

// Coalesce refreshes into the latest queue, retaining the four-request limit.
// Optional metadata never holds up the alert list or its live updates.
let metadataQueue = [];
let metadataLoading = false;
async function loadMetadataInBackground() {
  metadataQueue = [...state.definitions];
  if (metadataLoading) return;
  metadataLoading = true;
  try {
    while (metadataQueue.length) {
      const updated = await Promise.all(
        metadataQueue.splice(0, 4).map(loadDisplayUnits),
      );
      if (!updated.some(Boolean)) continue;
      renderLiveValues();
      if (state.view === "history" && state.historyLoaded) renderAlertHistory();
    }
    for (const path of displayMetadata.keys())
      if (!state.definitions.some((item) => item.pathPattern === path))
        displayMetadata.delete(path);
  } finally {
    metadataLoading = false;
  }
}
let ruleCatalogRequest = 0;
async function loadRuleCatalog() {
  const request = ++ruleCatalogRequest;
  const catalog = await alertRules.catalog();
  const defaults = catalog.entries.length
    ? await api("/policy-defaults")
    : undefined;
  if (request !== ruleCatalogRequest) return;
  state.ruleCatalog = catalog;
  state.ruleDefaults = defaults;
  state.definitions = alertRules.merge(
    state.storedDefinitions ?? [],
    catalog,
    defaults,
  );
  $("#rule-catalog-status").textContent = catalog.message ?? "";
  $("#rule-catalog-status").hidden = !catalog.message;
  elements.definitionCount.textContent = state.definitions.length;
  renderAlertHistoryDefinitionOptions();
  renderDefinitions();
}
async function load(preserveLoadedHistory = false) {
  if (state.loading) {
    state.reloadQueued = true;
    return;
  }
  state.loading = true;
  const revision = state.filterRevision;
  elements.error.hidden = true;
  elements.login.hidden = true;
  // Controls remain read-only until the independent access lookup succeeds.
  void loadAccess();
  void loadSummary().catch(showError);
  if ($(".system-diagnostics").open) void loadDiagnostics().catch(showError);
  loadVisibleView(preserveLoadedHistory);
  try {
    const historyFiltered = hasHistoryFilters();
    const searchParams = new URLSearchParams({ limit: "100" });
    const search = $("#unified-search").value.trim();
    if (search) searchParams.set("search", search);
    const [definitions, activeOccurrences, occurrences] = await Promise.all([
      allPages("/definitions"),
      allPages("/occurrences?state=active"),
      historyFiltered
        ? allPages(`/occurrences?${occurrenceParams()}`)
        : search
          ? allPages(`/occurrences?${searchParams}`)
          : api("/occurrences?limit=100"),
    ]);
    if (revision !== state.filterRevision) return;
    state.storedDefinitions = definitions;
    state.definitions = alertRules.merge(
      definitions,
      state.ruleCatalog ?? { entries: [], unavailable: true },
      state.ruleDefaults,
    );
    state.activeDefinitionIds = new Set(
      activeOccurrences.map((item) => item.definitionId),
    );
    state.occurrences = historyFiltered
      ? pageItems(occurrences)
      : mergeById(activeOccurrences, pageItems(occurrences));
    renderAlertHistoryDefinitionOptions();
    elements.activeCount.textContent = activeOccurrences.length;
    elements.definitionCount.textContent = state.definitions.length;
    elements.updated.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    liveZoneStates.clear();
    updateZoneStates();
    renderDefinitions();
    liveValues.setPaths([
      "environment.mode",
      ...definitions
        .filter(
          (item) =>
            item.sourceType !== "rule" &&
            item.pathPattern.startsWith("notifications.") &&
            definitionZones(item).length,
        )
        .map((item) => item.pathPattern),
      ...definitions
        .filter(
          (item) =>
            item.sourceType !== "rule" &&
            !item.pathPattern.startsWith("alerts."),
        )
        .map((item) => item.pathPattern.replace(/^notifications\./, "")),
    ]);
    void loadMetadataInBackground().catch(showError);
    void loadRuleCatalog().catch(showError);
  } catch (error) {
    showError(error);
  } finally {
    state.loading = false;
    if (state.reloadQueued) {
      state.reloadQueued = false;
      void load();
    }
  }
}

let reloadTimer;
let fallbackTimer;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => void load(true), 150);
}
function enableFallbackPolling() {
  if (!fallbackTimer) fallbackTimer = setInterval(() => void load(), 60_000);
}
function connectLiveUpdates() {
  if (!("EventSource" in window)) {
    enableFallbackPolling();
    return;
  }
  const events = new EventSource(`${apiBase}/events`);
  events.addEventListener("change", scheduleReload);
  events.addEventListener("open", () => {
    clearInterval(fallbackTimer);
    fallbackTimer = undefined;
    scheduleReload();
    if (state.followDefinition && state.selectedDefinition)
      void openDefinition(state.selectedDefinition);
  });
  events.addEventListener("error", enableFallbackPolling);
}

async function mutateOccurrence(id, action) {
  try {
    const result = await api(
      `/occurrences/${encodeURIComponent(id)}/${action}`,
      {
        method: "POST",
      },
    );
    await load();
    if (state.selectedOccurrence === id) await openOccurrence(id);
    const localAction = action === "acknowledge" ? "Acknowledged" : "Silenced";
    elements.drawerResult.textContent =
      result.status === "failed"
        ? result.message || "Signal K did not confirm the action."
        : result.message
          ? `${localAction} locally. ${result.message}`
          : result.upstream === "applied"
            ? `${localAction} locally and in Signal K.`
            : `${localAction} locally.`;
    $("#action-result").textContent = elements.drawerResult.textContent;
  } catch (error) {
    showError(error);
    elements.drawerResult.textContent = elements.error.textContent;
    $("#action-result").textContent = elements.error.textContent;
    const result =
      state.selectedOccurrence === id &&
      elements.drawer.classList.contains("is-open")
        ? elements.drawerResult
        : $("#action-result");
    result.scrollIntoView({ block: "nearest" });
  }
}
function renderDeliveryAttempts() {
  elements.deliveryAttempts.innerHTML = state.deliveryAttempts.length
    ? state.deliveryAttempts
        .map(
          (attempt) =>
            `<article class="event-row"><span class="event-dot ${audioWasSkipped(attempt) ? "skipped" : ""}"></span><div><strong>Attempt ${attempt.attemptNumber} · ${escapeHtml(deliveryStatus(attempt))}</strong>${renderSkipReason(attempt)}<time>${formatDate(attempt.startedAt)} → ${formatDate(attempt.finishedAt)}</time>${attempt.errorCode || attempt.errorMessage ? `<p>${escapeHtml([attempt.errorCode, attempt.errorMessage].filter(Boolean).join(" · "))}</p>` : ""}${!audioWasSkipped(attempt) && attempt.remoteId ? `<p>Remote ID: ${escapeHtml(attempt.remoteId)}</p>` : ""}</div></article>`,
        )
        .join("")
    : '<div class="empty">No delivery attempt has started yet.</div>';
  elements.moreDeliveryAttempts.hidden = !state.deliveryAttemptCursor;
}
function renderDeliveryDetail(delivery) {
  const alert = delivery.alert ?? {};
  const service = delivery.service ?? {};
  const alertTitle = alert.path
    ? alertName({ name: alert.name ?? alert.path, pathPattern: alert.path })
    : "Delivery details";
  const retryable = ["failed_retryable", "failed_terminal"].includes(
    delivery.state,
  );
  elements.deliveryDialogTitle.textContent = alertTitle;
  elements.deliveryDialogBody.innerHTML = `${messageMarkup(alert, alert.message ?? alert.path ?? "The related alert is no longer available.")}${conditionMarkup(alert)}<p class="cell-detail">${escapeHtml(alert.path ?? "Unknown alert path")}${alert.occurrenceNumber ? ` · occurrence ${alert.occurrenceNumber}` : ""}</p><dl class="detail-grid"><div><dt>Notification service</dt><dd>${escapeHtml(service.name ?? delivery.transportInstanceId)} · ${escapeHtml(service.type ?? "unknown")}</dd></div><div><dt>Operation</dt><dd>${escapeHtml(delivery.operation ?? "notify")}</dd></div><div><dt>Delivery cycle</dt><dd>${delivery.cycle ?? 1}${delivery.cycle > 1 ? ` (repeat ${delivery.cycle - 1})` : " (initial)"}</dd></div><div><dt>Status</dt><dd>${renderDeliveryStatus(delivery)}</dd></div><div><dt>Attempts</dt><dd>${delivery.attemptCount ?? 0}</dd></div><div><dt>Last attempt</dt><dd>${formatDate(delivery.lastAttemptAt)}</dd></div><div><dt>Next retry</dt><dd>${formatDate(delivery.nextAttemptAt)}</dd></div><div><dt>${audioWasSkipped(delivery) ? "Skipped" : service.type === "wyoming" ? "Accepted" : "Delivered"}</dt><dd>${formatDate(delivery.deliveredAt)}</dd></div><div><dt>Queued</dt><dd>${formatDate(delivery.createdAt)}</dd></div><div><dt>Remote delivery ID</dt><dd>${escapeHtml(audioWasSkipped(delivery) ? "—" : (delivery.remoteId ?? "—"))}</dd></div></dl>${delivery.lastErrorCode || delivery.lastErrorMessage ? `<section class="delivery-error"><h3>Latest error</h3><p><strong>${escapeHtml(delivery.lastErrorCode ?? "Delivery failed")}</strong>${delivery.lastErrorMessage ? ` · ${escapeHtml(delivery.lastErrorMessage)}` : ""}</p></section>` : ""}${renderPlaybackDetails(delivery.playback)}`;
  elements.deliveryRetry.hidden = !retryable;
  elements.deliveryRetry.dataset.id = delivery.id;
  elements.deliveryDelete.hidden = !retryable;
  elements.deliveryDelete.dataset.id = delivery.id;
}
async function refreshDeliveryDetail() {
  if (!state.selectedDelivery) return;
  const id = state.selectedDelivery;
  const [delivery, attempts] = await Promise.all([
    api(`/deliveries/${encodeURIComponent(id)}`),
    api(`/deliveries/${encodeURIComponent(id)}/attempts?limit=50`),
  ]);
  if (state.selectedDelivery !== id) return;
  state.deliveryAttempts = pageItems(attempts);
  state.deliveryAttemptCursor = attempts.nextCursor;
  renderDeliveryDetail(delivery);
  renderDeliveryAttempts();
}
async function openDelivery(id) {
  state.selectedDelivery = id;
  state.deliveryAttempts = [];
  state.deliveryAttemptCursor = undefined;
  elements.deliveryDialogTitle.textContent = "Loading delivery…";
  elements.deliveryDialogBody.innerHTML =
    '<div class="empty">Loading details…</div>';
  elements.deliveryAttempts.innerHTML =
    '<div class="empty">Loading attempts…</div>';
  elements.deliveryDialogResult.textContent = "";
  elements.deliveryRetry.hidden = true;
  elements.deliveryDelete.hidden = true;
  if (!elements.deliveryDialog.open) elements.deliveryDialog.showModal();
  try {
    await refreshDeliveryDetail();
  } catch (error) {
    elements.deliveryDialogBody.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}
async function loadMoreDeliveryAttempts() {
  if (!state.selectedDelivery || !state.deliveryAttemptCursor) return;
  try {
    const page = await api(
      `/deliveries/${encodeURIComponent(state.selectedDelivery)}/attempts?limit=50&cursor=${encodeURIComponent(state.deliveryAttemptCursor)}`,
    );
    state.deliveryAttempts = mergeById(state.deliveryAttempts, pageItems(page));
    state.deliveryAttemptCursor = page.nextCursor;
    renderDeliveryAttempts();
  } catch (error) {
    elements.deliveryDialogResult.textContent = error.message;
  }
}
function closeDeliveryDialog() {
  elements.deliveryDialog.close();
  state.selectedDelivery = undefined;
  state.deliveryAttempts = [];
  state.deliveryAttemptCursor = undefined;
}
function recentOccurrencesMarkup(occurrences, selectedId) {
  return `<section class="recent-occurrences"><h3>Recent occurrences</h3>${
    occurrences.length
      ? `<div class="recent-occurrence-list">${occurrences
          .map(
            (occurrence) =>
              `<button class="recent-occurrence${occurrence.id === selectedId ? " is-selected" : ""}" data-recent-occurrence-id="${escapeHtml(occurrence.id)}" type="button"${occurrence.id === selectedId ? ' aria-current="true"' : ""}><span><strong>Occurrence ${occurrence.occurrenceNumber}</strong><time>${formatDate(occurrence.startedAt)}</time></span><span><span class="alert-severity ${escapeHtml(occurrence.currentSeverity)}">${escapeHtml(occurrence.currentSeverity)}</span><small>${escapeHtml(occurrenceState(occurrence))}</small></span></button>`,
          )
          .join("")}</div>`
      : '<div class="empty compact-empty">This alert has never fired.</div>'
  }</section>`;
}
function bindRecentOccurrenceLinks() {
  elements.drawerBody
    .querySelectorAll("[data-recent-occurrence-id]")
    .forEach((button) =>
      button.addEventListener("click", () =>
        openOccurrence(button.dataset.recentOccurrenceId),
      ),
    );
}
function ruleDetails(definition) {
  const rule = definition?.metadata?.rule;
  if (!rule) return "";
  const scope = definition.pathPattern.includes("*")
    ? "Delivery settings apply to every instance of this rule. Each instance keeps its own alert history."
    : "Delivery settings apply to this rule, including its first occurrence.";
  return `<p class="field-help">${escapeHtml(definition.ruleStatus ?? "Rule status unavailable")} · ${scope}</p><p data-required-access="admin"><a href="/admin/#/e/signalk_alert_rules#rule=${encodeURIComponent(rule.slug)}" target="_blank" rel="noopener">Open rule in Alert Rules</a></p>`;
}

async function openDefinition(id) {
  const definition = state.definitions.find((item) => item.id === id);
  if (!definition) return;
  const revision = ++state.drawerRevision;
  state.followDefinition = true;
  elements.drawerTitle.textContent = definition.name ?? definition.pathPattern;
  state.selectedDefinition = id;
  syncDrawerDelivery();
  elements.drawerBody.innerHTML = '<div class="empty">Loading alert…</div>';
  elements.backdrop.hidden = false;
  elements.drawer.classList.add("is-open");
  elements.drawer.setAttribute("aria-hidden", "false");
  try {
    const page = definition.catalogOnly
      ? { items: [] }
      : await api(
          `/occurrences?definitionId=${encodeURIComponent(id)}&limit=5`,
        );
    const recent = pageItems(page);
    if (revision !== state.drawerRevision) return;
    const current = recent.find((item) => item.state === "active") ?? recent[0];
    if (current) return openOccurrence(current.id, true);
    await loadDisplayUnits(definition);
    if (revision !== state.drawerRevision) return;
    state.selectedOccurrence = undefined;
    state.selectedDefinition = id;
    elements.drawerBody.innerHTML = `<p class="cell-detail">${escapeHtml(definition.pathPattern)}</p><dl class="detail-grid"><div><dt>Status</dt><dd>Never fired</dd></div><div><dt>Last fired</dt><dd>—</dd></div><div><dt>Origin</dt><dd>${escapeHtml(definitionOrigin(definition.sourceType))}</dd></div></dl>${definitionZones(definition).length ? `<section class="drawer-zones"><h3>Defined zones</h3><div class="zone-ranges">${zoneBadges(definition)}</div></section>` : ""}${ruleDetails(definition)}${recentOccurrencesMarkup([], undefined)}<div class="drawer-actions">${drawerPolicyActions(definition)}</div>`;
    elements.drawerResult.textContent = "";
    elements.events.innerHTML =
      '<div class="empty">No occurrence timeline.</div>';
    elements.moreEvents.hidden = true;
    bindDrawerPolicyActions(definition);
    elements.drawer.focus();
  } catch (error) {
    showError(error);
  }
}
async function openOccurrence(id, followDefinition = false) {
  const revision = ++state.drawerRevision;
  state.followDefinition = followDefinition;
  try {
    const occurrence = await api(`/occurrences/${encodeURIComponent(id)}`);
    const definition = state.definitions.find(
      (item) => item.id === occurrence.definitionId,
    );
    const recentPage = await api(
      `/occurrences?definitionId=${encodeURIComponent(occurrence.definitionId)}&limit=5`,
    );
    const recent = pageItems(recentPage);
    await loadDisplayUnits(definition);
    if (revision !== state.drawerRevision) return;
    state.selectedOccurrence = id;
    state.selectedDefinition = occurrence.definitionId;
    state.eventCursor = undefined;
    elements.drawerTitle.textContent = definition?.name ?? occurrence.path;
    elements.drawerBody.innerHTML = `${messageMarkup(occurrence, occurrence.message ?? occurrence.path)}${conditionMarkup(occurrence)}${Number.isFinite(occurrence.messageSample?.value) ? `<p class="cell-detail">Reading captured ${formatDate(occurrence.messageSample.capturedAt)}</p>` : ""}<p class="cell-detail">${escapeHtml(occurrence.path)} · ${escapeHtml(sourceName(occurrence.sourceKey, occurrence.source))}</p><dl class="detail-grid">${occurrence.location ? `<div><dt>Location</dt><dd>${escapeHtml(occurrence.location)}</dd></div>` : ""}<div><dt>State</dt><dd>${escapeHtml(occurrenceState(occurrence))}</dd></div>${occurrence.coreAlert ? `<div><dt>Core alert ID</dt><dd>${escapeHtml(occurrence.coreAlert.id)}</dd></div><div><dt>Condition</dt><dd>${occurrence.coreAlert.clearReason === "displaced" ? "Unknown after displacement" : occurrence.coreAlert.latching ? "Momentary event" : occurrence.coreAlert.condition ? "Present" : "Ended"}</dd></div><div><dt>Related paths</dt><dd>${escapeHtml(occurrence.coreAlert.references?.join(", ") || "—")}</dd></div>` : ""}<div><dt>Severity</dt><dd>${escapeHtml(occurrence.maxSeverity)}</dd></div><div><dt>Acknowledged</dt><dd>${formatDate(occurrence.acknowledgedAt)}</dd></div><div><dt>Silenced</dt><dd>${formatDate(occurrence.silencedAt)}</dd></div><div><dt>Notification services</dt><dd>${escapeHtml(definition?.policy?.notifierIds?.join(", ") || "No delivery selected")}</dd></div><div><dt>Started</dt><dd>${formatDate(occurrence.startedAt)}</dd></div><div><dt>Cleared</dt><dd>${formatDate(occurrence.clearedAt)}</dd></div></dl>${definition && definitionZones(definition).length ? `<section class="drawer-zones"><h3>Defined zones</h3><div class="zone-ranges">${zoneBadges(definition)}</div></section>` : ""}${ruleDetails(definition)}${recentOccurrencesMarkup(recent, id)}<div class="drawer-actions" data-required-access="readwrite">${occurrenceActions(occurrence)}${drawerPolicyActions(definition)}</div>`;
    elements.drawerResult.textContent = "";
    bindRecentOccurrenceLinks();
    bindOccurrenceActions();
    bindDrawerPolicyActions(definition);
    elements.events.innerHTML = '<div class="empty">Loading history…</div>';
    elements.backdrop.hidden = false;
    elements.drawer.classList.add("is-open");
    elements.drawer.setAttribute("aria-hidden", "false");
    elements.drawer.focus();
    await loadEvents(false);
  } catch (error) {
    showError(error);
  }
}
async function loadEvents(append) {
  if (!state.selectedOccurrence) return;
  const revision = state.drawerRevision;
  const params = new URLSearchParams({ limit: "20" });
  if (append && state.eventCursor) params.set("cursor", state.eventCursor);
  try {
    const page = await api(
      `/occurrences/${encodeURIComponent(state.selectedOccurrence)}/events?${params}`,
    );
    if (revision !== state.drawerRevision) return;
    const html = pageItems(page)
      .map(
        (event) =>
          `<article class="event-row"><span class="event-dot"></span><div><strong>${escapeHtml(String(event.eventType).replaceAll("_", " "))}</strong><time>${formatDate(event.occurredAt)}</time>${eventLocation(event) ? `<p class="event-location">Location: ${escapeHtml(eventLocation(event))}</p>` : ""}${messageMarkup(event, event.messageSample?.message ?? event.message ?? event.payload?.message)}${conditionMarkup({ ...event, definitionId: state.selectedDefinition })}</div></article>`,
      )
      .join("");
    elements.events.innerHTML = append
      ? elements.events.innerHTML + html
      : html || '<div class="empty">No history events recorded.</div>';
    state.eventCursor = page.nextCursor;
    elements.moreEvents.hidden = !page.nextCursor;
  } catch (error) {
    elements.events.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}
function closeDrawer() {
  state.drawerRevision++;
  state.followDefinition = false;
  elements.drawer.classList.remove("is-open");
  elements.drawer.setAttribute("aria-hidden", "true");
  elements.backdrop.hidden = true;
  state.selectedOccurrence = undefined;
  state.selectedDefinition = undefined;
}

function setPolicyControlValues(policy) {
  $("#activation-delay").value = policy.activationDelaySeconds ?? 0;
  $("#minimum-severity").value = policy.minimumSeverity ?? "normal";
  $("#connectivity-mode").value = policy.connectivity?.mode ?? "queue";
  $("#wake-delay").value = policy.connectivity?.delaySeconds ?? 0;
  $("#speech-minimum-severity").value = policy.speechMinimumSeverity ?? "warn";
  $("#sound-enabled").checked = policy.soundEnabled !== false;
  $("#sound-id").value = policy.soundId ?? "";
  $("#speech-enabled").checked = policy.speechEnabled !== false;
  $("#speech-template").value =
    policy.speechTemplate ?? "{name}. {severity}. {message}";
  $("#speech-announce-clear").checked = policy.speechAnnounceClear === true;
}

function applyDefaultForField(field) {
  const defaults = state.policyDefaults;
  if (!defaults) return;
  const setters = {
    minimumSeverity: () =>
      ($("#minimum-severity").value = defaults.minimumSeverity),
    activationDelaySeconds: () =>
      ($("#activation-delay").value = defaults.activationDelaySeconds),
    connectivity: () => {
      $("#connectivity-mode").value = defaults.connectivity.mode;
      $("#wake-delay").value = defaults.connectivity.delaySeconds ?? 0;
      toggleWakeDelay();
    },
    notifierIds: () => {
      document.querySelectorAll('input[name="notifier"]').forEach((input) => {
        input.checked = defaults.notifierIds.includes(input.value);
      });
      document.querySelectorAll(".notifier-repeat").forEach((input) => {
        input.value = "";
      });
    },
    soundEnabled: () =>
      ($("#sound-enabled").checked = defaults.soundEnabled !== false),
    soundId: () => ($("#sound-id").value = defaults.soundId ?? ""),
    speechEnabled: () =>
      ($("#speech-enabled").checked = defaults.speechEnabled !== false),
    speechMinimumSeverity: () =>
      ($("#speech-minimum-severity").value = defaults.speechMinimumSeverity),
    speechTemplate: () =>
      ($("#speech-template").value = defaults.speechTemplate),
    speechAnnounceClear: () =>
      ($("#speech-announce-clear").checked =
        defaults.speechAnnounceClear === true),
  };
  setters[field]?.();
  if (field === "notifierIds") syncNotifierRepeatControls();
}

function syncNotifierRepeatControls() {
  const custom =
    document
      .querySelector(
        '[data-policy-field="notifierIds"] .policy-override-button',
      )
      ?.getAttribute("aria-pressed") === "true";
  document.querySelectorAll(".notifier-policy-option").forEach((option) => {
    const selected = option.querySelector('input[name="notifier"]')?.checked;
    const repeat = option.querySelector(".notifier-repeat");
    if (repeat) repeat.disabled = !custom || !selected;
  });
}

function setPolicyOverrideState(field, overridden) {
  const host = document.querySelector(`[data-policy-field="${field}"]`);
  if (!host) return;
  const button = host.querySelector(".policy-override-button");
  button.setAttribute("aria-pressed", String(overridden));
  button.textContent = overridden ? "Use global default" : "Customize";
  button.setAttribute(
    "aria-label",
    `${overridden ? "Use global default for" : "Customize"} ${policyFieldNames[field] ?? field}`,
  );
  button.classList.toggle("is-custom", overridden);
  host
    .querySelectorAll("input, select")
    .forEach((control) => (control.disabled = !overridden));
  if (field === "notifierIds") syncNotifierRepeatControls();
  if (field === "connectivity") $("#wake-delay").disabled = !overridden;
  if (!overridden) applyDefaultForField(field);
}

function initializePolicyOverrideControls() {
  document.querySelectorAll("[data-policy-field]").forEach((host) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "policy-override-button";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const field = host.dataset.policyField;
      const overridden = button.getAttribute("aria-pressed") !== "true";
      setPolicyOverrideState(field, overridden);
      updateInheritanceSummary();
    });
    host.querySelector(".policy-field-header").append(button);
  });
}

function selectedOverrideFields() {
  const visible = [...document.querySelectorAll(".policy-override-button")]
    .filter((button) => button.getAttribute("aria-pressed") === "true")
    .map((button) => button.closest("[data-policy-field]").dataset.policyField);
  return [...new Set([...state.policyHiddenOverrides, ...visible])];
}

function updateInheritanceSummary() {
  const count = selectedOverrideFields().length;
  $("#policy-inheritance-status").textContent = count
    ? `${count} custom ${count === 1 ? "setting" : "settings"}`
    : "Using global defaults";
  $("#policy-reset").disabled = count === 0;
}

function drawerPolicyActions(definition) {
  if (!definition) return "";
  const id = escapeHtml(definition.id);
  return `<button class="button button-primary drawer-settings" data-required-access="admin" data-id="${id}" type="button">Alert settings</button>`;
}

function syncDrawerDelivery() {
  const button = $("#quick-delivery");
  const definition = state.definitions.find(
    (item) => item.id === state.selectedDefinition,
  );
  $("#drawer-delivery").hidden = !definition;
  if (!definition) return;
  const enabled = definition.policy?.enabled !== false;
  button.setAttribute("aria-checked", String(enabled));
  button.textContent = enabled ? "On" : "Off";
}

function bindDrawerPolicyActions(definition) {
  syncDrawerDelivery();
  if (!definition) return;
  elements.drawerBody
    .querySelector(".drawer-settings")
    .addEventListener("click", () => openPolicy(definition.id));
}

$("#quick-delivery").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const current = state.definitions.find(
    (item) => item.id === state.selectedDefinition,
  );
  if (!current) return;
  button.disabled = true;
  try {
    const updated = await api(
      `/definitions/${encodeURIComponent(current.id)}/policy`,
      {
        method: "PATCH",
        body: JSON.stringify({
          enabled: current.policy?.enabled === false,
          ...(current.ruleDescriptor ? { rule: current.ruleDescriptor } : {}),
        }),
      },
    );
    state.definitions = state.definitions.map((item) =>
      item.id === current.id
        ? { ...item, ...updated, catalogOnly: false }
        : item,
    );
    renderDefinitions();
    if (state.selectedDefinition === current.id)
      elements.drawerResult.textContent = updated.policy.enabled
        ? "Delivery enabled for future occurrences."
        : "Delivery disabled for future occurrences. History and queued deliveries are kept.";
  } catch (error) {
    if (state.selectedDefinition === current.id)
      elements.drawerResult.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

async function openPolicy(id) {
  try {
    state.notifiers = pageItems(await api("/notifiers"));
  } catch (error) {
    showError(error);
    return;
  }
  const definition = state.definitions.find((item) => item.id === id);
  if (!definition) return;
  const policy = definition.policy ?? {};
  $("#policy-title").textContent = definition.name ?? definition.pathPattern;
  $("#policy-definition-id").value = id;
  state.policyDefaults = policy.defaults ?? policy;
  setPolicyControlValues(policy);
  toggleWakeDelay();
  elements.policyResult.textContent = "";
  const remove = $("#policy-remove");
  remove.hidden = false;
  $("#policy-remove-confirmation").hidden = true;
  $("#policy-remove-question").textContent =
    `Remove “${definition.name ?? definition.pathPattern}” and its stored history?`;
  const hasActive = state.activeDefinitionIds.has(id);
  remove.disabled = hasActive || definition.catalogOnly === true;
  remove.title = hasActive
    ? "Clear the active alert in Signal K before removing its stored data"
    : "Permanently remove this alert, its settings, and its complete history";
  $("#policy-remove-help").textContent = definition.catalogOnly
    ? "This rule has no stored history or settings to remove. Manage the rule in Alert Rules."
    : hasActive
      ? "This alert is active. Clear it in Signal K before removing its stored data."
      : "Permanently deletes this alert's settings and complete stored history. If Signal K still defines or publishes it, it will be discovered again using the current global defaults.";
  $("#notifier-options").innerHTML = state.notifiers.length
    ? state.notifiers
        .map((notifier) => {
          const id = typeof notifier === "string" ? notifier : notifier.id;
          const repeatOverride = policy.notifierRepeatOverrides?.[id];
          const globalRepeat =
            policy.defaults?.notifierRepeatIntervals?.[id] ??
            notifier.repeatIntervalSeconds ??
            0;
          const repeatDescription = globalRepeat
            ? `Global: every ${globalRepeat} seconds`
            : "Global: send once";
          return `<div class="notifier-policy-option"><label class="check-label"><input type="checkbox" name="notifier" value="${escapeHtml(id)}" ${(policy.notifierIds ?? []).includes(id) ? "checked" : ""} /><span>${escapeHtml(notifier.name ?? id)} <small>${escapeHtml(notifier.type ?? "")} · ${notifier.requiresInternet ? "Internet required" : "available offline"}${notifier.minimumSeverity ? ` · sends ${escapeHtml(notifier.minimumSeverity)} and above` : ""}</small></span></label><label class="notifier-repeat-field"><span>Repeat seconds <small>${escapeHtml(repeatDescription)}</small></span><input class="notifier-repeat" data-notifier-id="${escapeHtml(id)}" type="number" min="0" max="31536000" value="${repeatOverride === undefined ? "" : escapeHtml(repeatOverride)}" placeholder="Inherit" /></label></div>`;
        })
        .join("")
    : '<p class="alert-meta">No notification services are configured. Add one in the Signal K plugin settings first.</p>';
  document
    .querySelectorAll('input[name="notifier"]')
    .forEach((input) =>
      input.addEventListener("change", syncNotifierRepeatControls),
    );
  const overridden = new Set(policy.overriddenFields ?? []);
  state.policyHiddenOverrides = [...overridden].filter(
    (field) => !document.querySelector(`[data-policy-field="${field}"]`),
  );
  document
    .querySelectorAll("[data-policy-field]")
    .forEach((host) =>
      setPolicyOverrideState(
        host.dataset.policyField,
        overridden.has(host.dataset.policyField),
      ),
    );
  syncNotifierRepeatControls();
  updateInheritanceSummary();
  if (!elements.policyDialog.open) elements.policyDialog.showModal();
}
async function removeStoredAlert() {
  const id = $("#policy-definition-id").value;
  $("#policy-remove-confirmation").hidden = true;
  $("#policy-remove").hidden = false;
  $("#policy-remove").disabled = true;
  try {
    await api(`/definitions/${encodeURIComponent(id)}`, { method: "DELETE" });
    elements.policyDialog.close();
    closeDrawer();
    await load();
  } catch (error) {
    elements.policyResult.textContent = error.message;
    $("#policy-remove").disabled = false;
  }
}
function toggleWakeDelay() {
  $("#wake-delay-field").hidden =
    $("#connectivity-mode").value !== "wake_after";
}
async function savePolicy(event) {
  event.preventDefault();
  const id = $("#policy-definition-id").value;
  const mode = $("#connectivity-mode").value;
  const notifierIds = [
    ...document.querySelectorAll('input[name="notifier"]:checked'),
  ].map((item) => item.value);
  const definition = state.definitions.find((item) => item.id === id);
  const body = {
    ...(definition?.ruleDescriptor ? { rule: definition.ruleDescriptor } : {}),
    overrideFields: selectedOverrideFields(),
    activationDelaySeconds: Number($("#activation-delay").value),
    minimumSeverity: $("#minimum-severity").value,
    notifierIds,
    notifierRepeatOverrides: Object.fromEntries(
      [...document.querySelectorAll(".notifier-repeat")]
        .filter(
          (input) =>
            input.value !== "" &&
            notifierIds.includes(input.dataset.notifierId),
        )
        .map((input) => [input.dataset.notifierId, Number(input.value)]),
    ),
    soundEnabled: $("#sound-enabled").checked,
    ...($("#sound-id").value.trim()
      ? { soundId: $("#sound-id").value.trim() }
      : {}),
    speechEnabled: $("#speech-enabled").checked,
    speechMinimumSeverity: $("#speech-minimum-severity").value,
    speechTemplate: $("#speech-template").value,
    speechAnnounceClear: $("#speech-announce-clear").checked,
    connectivity:
      mode === "wake_after"
        ? { mode, delaySeconds: Number($("#wake-delay").value) }
        : { mode },
  };
  $("#policy-save").disabled = true;
  try {
    const updated = await api(`/definitions/${encodeURIComponent(id)}/policy`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    state.definitions = state.definitions.map((item) =>
      item.id === id ? { ...item, ...updated, catalogOnly: false } : item,
    );
    renderDefinitions();
    elements.policyResult.textContent = "Policy saved.";
    setTimeout(() => elements.policyDialog.close(), 500);
  } catch (error) {
    elements.policyResult.textContent = error.message;
  } finally {
    $("#policy-save").disabled = false;
  }
}

async function resetPolicy() {
  const id = $("#policy-definition-id").value;
  $("#policy-reset").disabled = true;
  try {
    const updated = await api(`/definitions/${encodeURIComponent(id)}/policy`, {
      method: "DELETE",
    });
    state.definitions = state.definitions.map((item) =>
      item.id === id ? updated : item,
    );
    renderDefinitions();
    await openPolicy(id);
    elements.policyResult.textContent = "Now using global defaults.";
  } catch (error) {
    elements.policyResult.textContent = error.message;
    $("#policy-reset").disabled = false;
  }
}

function selectView(view, moveFocus = false) {
  const previousView = state.view;
  state.view = view;
  $("#alerts-panel").hidden = view !== "alerts";
  $("#alert-history-panel").hidden = view !== "history";
  $("#deliveries-panel").hidden = view !== "deliveries";
  const dateLabel = {
    alerts: "Started",
    history: "Updated",
    deliveries: "Queued",
  }[view];
  $("label[for=unified-from]").textContent = `${dateLabel} after`;
  $("label[for=unified-to]").textContent = `${dateLabel} before`;
  document.querySelectorAll("[data-filter-view]").forEach((node) => {
    node.hidden = node.dataset.filterView !== view;
  });
  for (const [name, button] of [
    ["alerts", $("#alerts-tab")],
    ["history", $("#alert-history-tab")],
    ["deliveries", $("#deliveries-tab")],
  ]) {
    const selected = name === view;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
    if (selected && moveFocus) button.focus();
  }
  history.replaceState(
    null,
    "",
    view === "alerts" ? location.pathname : `#${view}`,
  );
  // The initial load handles deep links; later selections fetch fresh tab data.
  if (previousView !== undefined && previousView !== view) {
    clearTimeout(filterTimer);
    elements.error.hidden = true;
    if (view === "alerts") void load();
    else loadVisibleView();
  }
}

$(".system-diagnostics").addEventListener("toggle", (event) => {
  if (event.target.open) void loadDiagnostics().catch(showError);
});
$("#refresh").addEventListener("click", () => {
  alertRules.invalidate();
  void load();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    alertRules.invalidate();
    void load();
  }
});
elements.notifierTests.addEventListener("click", (event) => {
  const button = event.target.closest("[data-test-notifier]");
  if (button) void runNotifierTest(button);
});
let filterTimer;
function applyViewFilters() {
  state.filterRevision++;
  elements.error.hidden = true;
  if (state.view === "history") void loadAlertHistory().catch(showError);
  else if (state.view === "deliveries") void loadDeliveries().catch(showError);
  else void load();
}
$("#unified-filters").addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(filterTimer);
  applyViewFilters();
});
$("#unified-search").addEventListener("input", () => {
  clearTimeout(filterTimer);
  state.filterRevision++;
  if (state.view === "alerts" && !hasHistoryFilters()) renderDefinitions();
  filterTimer = setTimeout(applyViewFilters, 250);
});
$("#unified-filters").addEventListener("change", (event) => {
  if (event.target.id !== "unified-search") {
    clearTimeout(filterTimer);
    applyViewFilters();
  }
});
$("#unified-clear").addEventListener("click", () => {
  clearTimeout(filterTimer);
  $("#unified-filters").reset();
  applyViewFilters();
});
elements.moreDeliveries.addEventListener("click", () =>
  loadDeliveries(true).catch(showError),
);
elements.moreAlertHistory.addEventListener("click", () =>
  loadAlertHistory(true).catch(showError),
);
elements.moreEvents.addEventListener("click", () => loadEvents(true));
elements.moreDeliveryAttempts.addEventListener(
  "click",
  loadMoreDeliveryAttempts,
);
$("#drawer-close").addEventListener("click", closeDrawer);
elements.backdrop.addEventListener("click", closeDrawer);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && elements.drawer.classList.contains("is-open"))
    closeDrawer();
});
$("#connectivity-mode").addEventListener("change", toggleWakeDelay);
$("#policy-form").addEventListener("submit", savePolicy);
$("#policy-close").addEventListener("click", () =>
  elements.policyDialog.close(),
);
$("#policy-cancel").addEventListener("click", () =>
  elements.policyDialog.close(),
);
$("#policy-remove").addEventListener("click", () => {
  $("#policy-remove").hidden = true;
  $("#policy-remove-confirmation").hidden = false;
  $("#policy-remove-cancel").focus();
});
$("#policy-remove-cancel").addEventListener("click", () => {
  $("#policy-remove-confirmation").hidden = true;
  $("#policy-remove").hidden = false;
  $("#policy-remove").focus();
});
$("#policy-remove-confirm").addEventListener("click", removeStoredAlert);
$("#policy-reset").addEventListener("click", resetPolicy);
initializePolicyOverrideControls();
for (const [view, button] of [
  ["alerts", $("#alerts-tab")],
  ["history", $("#alert-history-tab")],
  ["deliveries", $("#deliveries-tab")],
]) {
  button.addEventListener("click", () => selectView(view));
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const views = ["alerts", "history", "deliveries"];
    const offset = event.key === "ArrowRight" ? 1 : -1;
    selectView(
      views[(views.indexOf(view) + offset + views.length) % views.length],
      true,
    );
  });
}
$("#delivery-dialog-close").addEventListener("click", closeDeliveryDialog);
$("#delivery-dialog-done").addEventListener("click", closeDeliveryDialog);
elements.deliveryDialog.addEventListener("close", () => {
  state.selectedDelivery = undefined;
});
elements.deliveryRetry.addEventListener("click", async () => {
  const id = elements.deliveryRetry.dataset.id;
  if (!id) return;
  elements.deliveryRetry.disabled = true;
  elements.deliveryDialogResult.textContent = "Scheduling this delivery…";
  try {
    await api(`/deliveries/${encodeURIComponent(id)}/retry`, {
      method: "POST",
    });
    elements.deliveryDialogResult.textContent = "Delivery scheduled for retry.";
    await load();
  } catch (error) {
    elements.deliveryDialogResult.textContent = error.message;
  } finally {
    elements.deliveryRetry.disabled = false;
  }
});
elements.deliveryDelete.addEventListener("click", async () => {
  const id = elements.deliveryDelete.dataset.id;
  if (
    !id ||
    !window.confirm(
      "Delete this failed delivery and its complete attempt history? The alert occurrence and alert history will be kept.",
    )
  )
    return;
  elements.deliveryDelete.disabled = true;
  elements.deliveryRetry.disabled = true;
  elements.deliveryDialogResult.textContent = "Deleting this delivery…";
  try {
    await api(`/deliveries/${encodeURIComponent(id)}`, { method: "DELETE" });
    closeDeliveryDialog();
    await load();
  } catch (error) {
    elements.deliveryDialogResult.textContent = error.message;
  } finally {
    elements.deliveryDelete.disabled = false;
    elements.deliveryRetry.disabled = false;
  }
});
$("#retry").addEventListener("click", async () => {
  $("#retry").disabled = true;
  try {
    await api("/retry", { method: "POST" });
    await load();
  } catch (error) {
    showError(error);
  } finally {
    $("#retry").disabled = false;
  }
});
$("#delete-failed").addEventListener("click", async () => {
  if (
    !window.confirm(
      "Delete every failed delivery and its attempt history? Alert occurrences and alert history will be kept.",
    )
  )
    return;
  const button = $("#delete-failed");
  button.disabled = true;
  elements.deliveryBulkResult.textContent = "Deleting failed deliveries…";
  try {
    const result = await api("/deliveries", { method: "DELETE" });
    elements.deliveryBulkResult.textContent = `${result.count} failed ${result.count === 1 ? "delivery" : "deliveries"} deleted.`;
    await load();
  } catch (error) {
    elements.deliveryBulkResult.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
function viewFromHash() {
  return location.hash === "#deliveries"
    ? "deliveries"
    : location.hash === "#history"
      ? "history"
      : "alerts";
}
window.addEventListener("hashchange", () => selectView(viewFromHash()));
selectView(viewFromHash());
connectLiveUpdates();
void load();

function renderSnooze() {
  const snooze = state.lastStatus?.snooze;
  $("#snooze-banner").hidden = !snooze?.active;
  if (!snooze?.active) return;
  const remaining = Math.max(
    0,
    Math.ceil((Date.parse(snooze.endsAt) - Date.now()) / 1000),
  );
  const stateName = snooze.navigationState?.value;
  $("#snooze-banner").classList.toggle("is-bypassed", snooze.bypassed === true);
  $("#snooze-summary").textContent = snooze.bypassed
    ? `Snooze active but bypassed: ${stateName ? `navigation.state is ${stateName}` : "navigation.state is unavailable"}. Notifications continue until the vessel is anchored or moored. Snooze ends ${formatDate(snooze.endsAt)}.`
    : `All notifications snoozed until ${formatDate(snooze.endsAt)} · ${Math.floor(remaining / 60)}m ${remaining % 60}s remaining${snooze.guardEnabled ? ` · navigation.state is ${stateName}` : ""}`;
  $("#snooze-cleanup").textContent = snooze.cleanupError ?? "";
}
function renderQuietHoursOverride() {
  $("#quiet-hours-override-banner").hidden =
    state.lastStatus?.quietHours?.enabled !== false;
}
setInterval(renderSnooze, 1000);
$("#snooze-open").addEventListener("click", () => {
  $("#snooze-result").textContent = "";
  $("#snooze-dialog").showModal();
});
$("#snooze-cancel").addEventListener("click", () =>
  $("#snooze-dialog").close(),
);
$("#snooze-duration").addEventListener("change", () => {
  $("#snooze-custom-label").hidden = $("#snooze-duration").value !== "custom";
});
$("#snooze-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const durationSeconds =
    $("#snooze-duration").value === "custom"
      ? Number($("#snooze-custom").value) * 60
      : Number($("#snooze-duration").value);
  const button = event.submitter;
  button.disabled = true;
  try {
    await api("/snooze", {
      method: "POST",
      body: JSON.stringify({ durationSeconds }),
    });
    $("#snooze-dialog").close();
    await load();
  } catch (error) {
    $("#snooze-result").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
$("#snooze-end").addEventListener("click", async (event) => {
  event.currentTarget.disabled = true;
  try {
    await api("/snooze", { method: "DELETE" });
    await load();
  } catch (error) {
    showError(error);
  } finally {
    $("#snooze-end").disabled = false;
  }
});
