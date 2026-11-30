import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { NormalizedAlert } from "../src/alerts/types";
import { normalizeCoreAlert } from "../src/signalk/core-alerts";
import { AlertDatabase } from "../src/storage/db";
import { schema } from "../src/storage/schema";
import { coreFixture } from "./fixtures/core-alert";

const active = (overrides: Partial<NormalizedAlert> = {}): NormalizedAlert => ({
  sourceKey: "notifications.navigation.anchor",
  path: "notifications.navigation.anchor",
  state: "active",
  severity: "alarm",
  message: "Anchor dragging",
  ...overrides,
});

describe("occurrence storage", () => {
  const databases: AlertDatabase[] = [];
  const directories: string[] = [];

  afterEach(() => {
    for (const database of databases) database.close();
    databases.length = 0;
    for (const directory of directories)
      rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  const database = () => {
    const result = new AlertDatabase();
    databases.push(result);
    return result;
  };

  it("can record the next occurrence after retention removes an older one", () => {
    const db = database();
    const clear = active({ state: "cleared", severity: "normal" });
    const old = new Date("2025-01-01");
    db.ingest(active(), [], old);
    db.ingest(clear, [], old);
    db.ingest(active(), []);
    db.ingest(clear, []);
    db.pruneOccurrences(new Date("2025-01-02"), 100);
    expect(db.ingest(active(), [])?.occurrenceNumber).toBe(3);
  });

  it("migrates receipt samples transactionally without inventing old values and survives restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "message-samples-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    let db = new AlertDatabase(filename);
    const message = "273.15 < value < 300";
    const before = db.ingest(active({ message }), ["ntfy"]);
    for (const table of ["alert_occurrences", "alert_events", "deliveries"])
      db.db.exec(`ALTER TABLE ${table} DROP COLUMN message_sample_json`);
    db.db.exec("PRAGMA user_version=1");
    db.close();
    db = new AlertDatabase(filename);
    expect(db.migrationApplied).toBe(true);
    expect(db.getAlert(before!.id).messageSample).toBeUndefined();
    const sample = {
      message,
      value: 280.15,
      units: "K",
      capturedAt: "2026-10-09T00:00:00Z",
    };
    db.ingest(
      active({ message, messageSample: sample, sourcePayload: { message } }),
      ["ntfy"],
    );
    expect(db.listDeliveries()[0].alertSnapshot?.messageSample).toBeUndefined();
    expect(db.listAlertEvents().map((event) => event.eventType)).toEqual([
      "raised",
    ]);
    // A startup replay has no new sample; it must preserve the durable reading.
    db.ingest(active({ message }), ["ntfy"]);
    expect(db.getAlert(before!.id).messageSample).toEqual(sample);
    db.close();
    db = new AlertDatabase(filename);
    databases.push(db);
    expect(db.migrationApplied).toBe(false);
    expect(db.getAlert(before!.id).messageSample).toEqual(sample);
    expect(db.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 6,
    });
  });

  it("retains structured conditions across edits, clear, restart and pending delivery", () => {
    const directory = mkdtempSync(join(tmpdir(), "condition-snapshot-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    let db = new AlertDatabase(filename);
    const message = "Check door 2; temperature 280 K";
    const sample = {
      message,
      units: "K",
      value: 285.15,
      capturedAt: "2026-11-29T00:00:00Z",
      condition: {
        path: "environment.refrigerator.temperature",
        state: "alarm",
        lower: 279.15,
        upper: 293.15,
        messageType: "default" as const,
      },
    };
    const original = db.ingest(active({ message, messageSample: sample }), [
      "ntfy",
    ])!;
    const next = {
      ...sample,
      value: 286.15,
      condition: {
        ...sample.condition,
        upper: 300,
        messageType: "custom" as const,
      },
    };
    db.ingest(active({ message, messageSample: next }), ["ntfy"]);
    expect(db.getAlert(original.id).messageSample).toEqual(next);
    db.ingest(
      active({
        state: "cleared",
        severity: "normal",
        message: undefined,
        sourcePayload: null,
      }),
      ["ntfy"],
    );
    db.close();
    db = new AlertDatabase(filename);
    databases.push(db);
    expect(db.getAlert(original.id).currentState).toBe("cleared");
    expect(db.listDeliveries()[0].alertSnapshot?.message).toBe(message);
    expect(db.getAlert(original.id).messageSample).toBeUndefined();
    expect(
      db
        .listAlertEvents(original.id)
        .find((event) => event.eventType === "raised")?.messageSample,
    ).toEqual(sample);
    expect(db.listDeliveries()[0].alertSnapshot?.messageSample).toEqual(sample);
    expect(db.listDeliveries()[0].state).toBe("pending");
    expect(db.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 6,
    });
  });

  it("keeps the raised sample in history and delivery snapshots during value updates", () => {
    const db = database();
    const message = "273.15 < value < 300";
    const first = {
      message,
      value: 280.15,
      units: "K",
      capturedAt: "2026-10-09T00:00:00Z",
    };
    const second = {
      ...first,
      value: 281.15,
      capturedAt: "2026-10-09T00:01:00Z",
    };
    const occurrence = db.ingest(
      active({ message, messageSample: first, sourcePayload: { message } }),
      ["ntfy"],
    );
    db.ingest(
      active({ message, messageSample: second, sourcePayload: { message } }),
      ["ntfy"],
    );
    db.ingest(
      active({
        state: "cleared",
        severity: "normal",
        message: undefined,
        sourcePayload: null,
      }),
      ["ntfy"],
    );
    expect(db.listDeliveries()[0].alertSnapshot?.messageSample).toEqual(first);
    expect(
      db.listAlertEvents(occurrence!.id).map((event) => event.messageSample),
    ).toEqual([first, undefined]);
    const raised = db
      .queryAlertHistory()
      .items.find((event) => event.eventType === "raised");
    expect(raised?.messageSample).toEqual(first);
    expect(raised?.payload).toEqual({ message });
  });

  it("searches occurrence and event history by path, source, message, and event text", () => {
    const db = database();
    const occurrence = db.ingest(
      active({ message: "Anchor dragging", source: "gps.primary" }),
      ["ntfy"],
    )!;
    expect(
      db.queryOccurrences({ search: "ANCHOR" }).items.map((row) => row.id),
    ).toContain(occurrence.id);
    expect(db.queryOccurrences({ search: "gps.primary" }).items).toHaveLength(
      1,
    );
    expect(db.queryOccurrences({ search: "no-such-value" }).items).toHaveLength(
      0,
    );
    const events = db.queryAlertHistory({ search: "dragging" }).items;
    expect(events.some((row) => row.alertId === occurrence.id)).toBe(true);
    expect(db.queryAlertHistory({ search: "not-found" }).items).toHaveLength(0);
    expect(db.queryAlertHistory({ search: "RAISED" }).items).not.toHaveLength(
      0,
    );
  });

  it("does not match an old raised message against the occurrence's newer message", () => {
    const db = database();
    db.ingest(
      active({
        message: "Original location",
        sourcePayload: { message: "Original location" },
      }),
      [],
    );
    const raised = db.queryAlertHistory({ eventType: "raised" }).items[0];
    db.ingest(
      active({
        message: "New location",
        sourcePayload: { message: "New location" },
      }),
      [],
    );
    expect(
      db
        .queryAlertHistory({ search: "New location" })
        .items.map((row) => row.id),
    ).not.toContain(raised.id);
    expect(
      db
        .queryAlertHistory({ search: "Original location" })
        .items.map((row) => row.id),
    ).toContain(raised.id);
  });

  it("filters history by the displayed event severity through escalation and clear", () => {
    const db = database();
    db.ingest(
      active({
        severity: "warn",
        sourcePayload: { state: "warn", message: "Low depth" },
      }),
      [],
    );
    db.ingest(
      active({ severity: "alarm", sourcePayload: { state: "alarm" } }),
      [],
    );
    db.ingest(
      active({
        state: "cleared",
        severity: "normal",
        sourcePayload: { state: "normal" },
      }),
      [],
    );
    for (const severity of ["warn", "alarm", "normal"] as const) {
      const expected = db
        .queryAlertHistory()
        .items.filter((row) => row.severity === severity);
      expect(expected.length).toBeGreaterThan(0);
      expect(
        db.queryAlertHistory({ severity }).items.map((row) => row.id),
      ).toEqual(expected.map((row) => row.id));
    }
  });

  it("preserves non-ASCII text while folding ASCII search case", () => {
    const db = database();
    db.ingest(active({ message: "ÉCHOUAGE" }), ["ntfy"]);
    expect(db.queryOccurrences({ search: "Échouage" }).items).toHaveLength(1);
    expect(db.queryAlertHistory({ search: "Échouage" }).items).not.toHaveLength(
      0,
    );
    expect(
      db.queryDeliveries(10, undefined, true, { search: "Échouage" }).total,
    ).toBe(1);
  });

  it("combines literal search with dates, state and pagination before limiting history", () => {
    const db = database();
    for (let index = 0; index < 5; index++) {
      db.ingest(
        active({
          sourceKey: `notifications.test.search${index}`,
          path: `notifications.test.search${index}`,
          message: index % 2 ? "Unrelated" : "Reserve 50%_remaining",
          source: "gps.backup",
        }),
        [],
        new Date(`2026-11-0${index + 1}T00:00:00Z`),
      );
    }
    const filters = {
      search: "50%_",
      from: new Date("2026-11-01T00:00:00Z"),
      to: new Date("2026-11-05T00:00:00Z"),
      state: "active" as const,
      severity: "alarm" as const,
      limit: 1,
    };
    const occurrences: string[] = [];
    const events: number[] = [];
    let cursor: string | undefined;
    do {
      const page = db.queryOccurrences({ ...filters, cursor });
      occurrences.push(...page.items.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    do {
      const page = db.queryAlertHistory({
        ...filters,
        eventType: "raised",
        cursor,
      });
      events.push(...page.items.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(occurrences).toHaveLength(3);
    expect(new Set(occurrences).size).toBe(3);
    expect(events).toHaveLength(3);
    expect(new Set(events).size).toBe(3);
    expect(
      db.queryAlertHistory({ ...filters, state: "cleared" }).items,
    ).toEqual([]);
    expect(db.queryOccurrences({ search: "' OR 1=1 --" }).items).toEqual([]);
    expect(
      db.queryAlertHistory({ search: "gps.backup", eventType: "raised" }).items,
    ).toHaveLength(5);
  });

  it("creates the complete current schema directly", () => {
    const db = database();

    expect(db.schemaVersion()).toBe(6);
    const occurrenceColumns = db.db
      .prepare("PRAGMA table_info(alert_occurrences)")
      .all()
      .map((column) => (column as { name: string }).name);
    expect(occurrenceColumns).toEqual(
      expect.arrayContaining([
        "source",
        "activation_due_at",
        "sound_enabled",
        "sound_id",
        "speech_enabled",
        "speech_minimum_severity",
        "speech_template",
      ]),
    );
    expect(occurrenceColumns).not.toContain("dismissed_at");
    expect(
      db.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db.db
        .prepare("PRAGMA table_info(alert_policies)")
        .all()
        .map((column) => (column as { name: string }).name),
    ).toEqual(
      expect.arrayContaining([
        "speech_minimum_severity",
        "sound_enabled",
        "sound_id",
        "speech_enabled",
        "speech_template",
        "speech_announce_clear",
      ]),
    );
    expect(
      db.db
        .prepare("PRAGMA table_info(occurrence_notifiers)")
        .all()
        .map((column) => (column as { name: string }).name),
    ).toEqual(
      expect.arrayContaining([
        "supports_acknowledgement",
        "repeat_after_seconds",
        "next_repeat_at",
      ]),
    );
    expect(
      db.db
        .prepare("PRAGMA table_info(deliveries)")
        .all()
        .map((column) => (column as { name: string }).name),
    ).toEqual(
      expect.arrayContaining([
        "cycle",
        "snapshot_state",
        "snapshot_severity",
        "snapshot_message",
        "snapshot_at",
      ]),
    );
    expect(
      db.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='wyoming_playbacks'",
        )
        .all(),
    ).toHaveLength(1);
    expect(db.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("adds durable Wyoming playback storage to the preceding schema", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-playback-schema-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const previousSchema = schema.replace(
      /CREATE TABLE IF NOT EXISTS wyoming_playbacks[\s\S]*?ON wyoming_playbacks\(state, updated_at\);\n/,
      "",
    );
    const existing = new DatabaseSync(filename);
    existing.exec(previousSchema);
    existing.close();

    const migrated = new AlertDatabase(filename);
    databases.push(migrated);

    expect(migrated.migrationApplied).toBe(true);
    expect(
      migrated.db
        .prepare("PRAGMA table_info(wyoming_playbacks)")
        .all()
        .map((column) => (column as { name: string }).name),
    ).toEqual(
      expect.arrayContaining([
        "announcement_id",
        "delivery_id",
        "kind",
        "state",
        "targets_json",
        "terminal_at",
      ]),
    );
    expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("adds optional policy and delivery snapshot columns without data loss", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-wyoming-schema-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const previousSchema = schema
      .replace(
        "  sound_enabled INTEGER,\n  sound_id TEXT,\n  speech_enabled INTEGER,\n",
        "",
      )
      .replace(
        "  sound_enabled INTEGER NOT NULL DEFAULT 1,\n  sound_id TEXT,\n  speech_enabled INTEGER NOT NULL DEFAULT 1,\n  speech_minimum_severity TEXT NOT NULL DEFAULT 'warn',\n",
        "",
      )
      .replace(
        "  snapshot_state TEXT,\n  snapshot_severity TEXT,\n  snapshot_message TEXT,\n  snapshot_at TEXT,\n",
        "",
      );
    const existing = new DatabaseSync(filename);
    existing.exec(previousSchema);
    existing
      .prepare(
        `INSERT INTO alert_definitions
          (id, source_type, path_pattern, name, created_at, updated_at)
         VALUES ('anchor', 'recognized', ?, 'Anchor', ?, ?)`,
      )
      .run(
        active().path,
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
    existing.close();

    const migrated = new AlertDatabase(filename);
    databases.push(migrated);
    expect(migrated.migrationApplied).toBe(true);
    expect(migrated.listDefinitions()).toMatchObject([{ id: "anchor" }]);
    expect(
      migrated.db
        .prepare("PRAGMA table_info(alert_occurrences)")
        .all()
        .map((column) => (column as { name: string }).name),
    ).toEqual(
      expect.arrayContaining([
        "sound_enabled",
        "sound_id",
        "speech_enabled",
        "speech_minimum_severity",
      ]),
    );
    expect(
      migrated.db
        .prepare("PRAGMA table_info(deliveries)")
        .all()
        .map((column) => (column as { name: string }).name),
    ).toEqual(
      expect.arrayContaining([
        "snapshot_state",
        "snapshot_severity",
        "snapshot_message",
        "snapshot_at",
      ]),
    );

    migrated.close();
    databases.length = 0;
    const reopened = new AlertDatabase(filename);
    databases.push(reopened);
    expect(reopened.migrationApplied).toBe(false);
  });

  it("migrates the previous repeat schema without losing stored data", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-legacy-repeat-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const legacySchema = schema
      .replace(
        "  speech_minimum_severity TEXT,",
        "  rearm_after_seconds INTEGER,\n  speech_minimum_severity TEXT,",
      )
      .replace("  repeat_override_seconds INTEGER,\n", "")
      .replace(
        '  connectivity_json TEXT NOT NULL DEFAULT \'{"mode":"queue"}\',',
        '  rearm_after_seconds INTEGER,\n  connectivity_json TEXT NOT NULL DEFAULT \'{"mode":"queue"}\',',
      )
      .replace("  repeat_after_seconds INTEGER NOT NULL DEFAULT 0,\n", "")
      .replace("  next_repeat_at TEXT,\n", "")
      .replace(
        "CREATE INDEX IF NOT EXISTS occurrence_notifier_repeat_idx\n  ON occurrence_notifiers(next_repeat_at) WHERE next_repeat_at IS NOT NULL;\n\n",
        "",
      )
      .replace("  cycle INTEGER NOT NULL DEFAULT 1,\n", "")
      .replace(
        "UNIQUE(alert_id, transport_instance_id, operation, cycle)",
        "UNIQUE(alert_id, transport_instance_id, operation)",
      );
    const legacy = new DatabaseSync(filename);
    legacy.exec("PRAGMA foreign_keys=ON;");
    legacy.exec(legacySchema);
    const timestamp = "2026-01-01T00:00:00.000Z";
    legacy
      .prepare(
        `INSERT INTO alert_definitions
          (id, source_type, path_pattern, name, created_at, updated_at)
         VALUES (?, 'recognized', ?, 'Anchor', ?, ?)`,
      )
      .run("anchor", active().path, timestamp, timestamp);
    legacy
      .prepare(
        `INSERT INTO alert_policies
          (definition_id, enabled, rearm_after_seconds, override_fields_json, updated_at)
         VALUES ('anchor', 1, 60, '["rearmAfterSeconds"]', ?)`,
      )
      .run(timestamp);
    legacy
      .prepare(
        `INSERT INTO alert_policy_notifiers
          (definition_id, transport_instance_id) VALUES ('anchor', 'ntfy')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO alert_occurrences
          (id, definition_id, occurrence_number, source_key, path, started_at,
           received_at, last_seen_at, current_state, current_severity,
           max_severity, message, rearm_after_seconds, activation_state,
           created_at, updated_at)
         VALUES ('occurrence-1', 'anchor', 1, ?, ?, ?, ?, ?, 'active', 'alarm',
                 'alarm', 'Anchor dragging', 60, 'eligible', ?, ?)`,
      )
      .run(
        active().sourceKey,
        active().path,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
      );
    legacy
      .prepare(
        `INSERT INTO occurrence_notifiers
          (alert_id, transport_instance_id) VALUES ('occurrence-1', 'ntfy')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO alert_events (alert_id, event_type, occurred_at)
         VALUES ('occurrence-1', 'raised', ?)`,
      )
      .run(timestamp);
    legacy
      .prepare(
        `INSERT INTO deliveries
          (id, alert_id, transport_instance_id, operation, state, attempt_count,
           last_attempt_at, delivered_at, remote_id, created_at, updated_at)
         VALUES ('delivery-1', 'occurrence-1', 'ntfy', 'notify', 'delivered', 1,
                 ?, ?, 'remote-1', ?, ?)`,
      )
      .run(timestamp, timestamp, timestamp, timestamp);
    legacy
      .prepare(
        `INSERT INTO delivery_attempts
          (delivery_id, attempt_number, started_at, finished_at, outcome, remote_id)
         VALUES ('delivery-1', 1, ?, ?, 'delivered', 'remote-1')`,
      )
      .run(timestamp, timestamp);
    legacy
      .prepare(
        `INSERT INTO wake_requests (alert_id, wake_due_at, updated_at)
         VALUES ('occurrence-1', '2026-01-01T00:05:00.000Z', ?)`,
      )
      .run(timestamp);
    legacy.close();

    const migrated = new AlertDatabase(filename);
    databases.push(migrated);
    expect(migrated.migrationApplied).toBe(true);
    expect(migrated.listDefinitions()).toHaveLength(1);
    expect(migrated.getPolicy("anchor")).toMatchObject({
      notifierIds: ["ntfy"],
      notifierRepeatOverrides: { ntfy: 60 },
      overrideFields: ["notifierIds"],
    });
    expect(migrated.getAlert("occurrence-1")).toMatchObject({
      message: "Anchor dragging",
      currentState: "active",
    });
    expect(migrated.listAlertEvents("occurrence-1")).toHaveLength(1);
    expect(migrated.listDeliveriesForAlert("occurrence-1")).toMatchObject([
      { id: "delivery-1", cycle: 1, remoteId: "remote-1" },
    ]);
    expect(migrated.listDeliveryAttempts("delivery-1")).toHaveLength(1);
    expect(migrated.listWakeRequests()).toHaveLength(1);
    expect(migrated.nextDeliveryDueAt()).toEqual(
      new Date("2026-01-01T00:01:00.000Z"),
    );
    expect(
      migrated.processDueRepeats(new Date("2026-01-01T00:01:00.000Z")),
    ).toBe(1);
    expect(migrated.listDeliveriesForAlert("occurrence-1")).toHaveLength(2);
    expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    migrated.close();
    databases.length = 0;
    const reopened = new AlertDatabase(filename);
    databases.push(reopened);
    expect(reopened.migrationApplied).toBe(false);
    expect(reopened.listDeliveriesForAlert("occurrence-1")).toHaveLength(2);
  });

  it("stores raise-clear-raise as distinct visible occurrences", () => {
    const db = database();
    const first = db.ingest(
      active(),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
    )!;
    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["ntfy"],
      new Date("2026-01-01T00:01:00Z"),
    );
    const second = db.ingest(
      active(),
      ["ntfy"],
      new Date("2026-01-01T00:03:00Z"),
    )!;

    expect(second.id).not.toBe(first.id);
    expect(second.occurrenceNumber).toBe(2);
    expect(db.listOccurrences()).toHaveLength(2);
    expect(
      db.listAlertEvents(first.id).map((event) => event.eventType),
    ).toEqual(["raised", "cleared"]);
    expect(db.listDeliveries()).toHaveLength(2);
  });

  it("does not fabricate an occurrence for an orphan clear", () => {
    const db = database();
    const result = db.ingest(active({ state: "cleared", severity: "normal" }), [
      "ntfy",
    ]);
    expect(result).toBeUndefined();
    expect(db.listOccurrences()).toEqual([]);
    expect(db.listDeliveries()).toEqual([]);
  });

  it("refreshes the occurrence timestamps without logging unchanged repeats", () => {
    const db = database();
    const first = new Date("2026-01-01T00:00:00Z");
    const last = new Date("2026-01-01T00:01:00Z");
    const message = "Anchor dragging";
    const sample = { message, value: 12, units: "m" };
    const occurrence = db.ingest(
      active({
        sourceTimestamp: first,
        sourcePayload: { state: "alarm", message },
        messageSample: { ...sample, capturedAt: first.toISOString() },
      }),
      ["ntfy"],
      first,
    )!;
    db.ingest(
      active({
        sourceTimestamp: last,
        sourcePayload: { message, state: "alarm", value: 13 },
        messageSample: { ...sample, value: 13, capturedAt: last.toISOString() },
      }),
      ["ntfy"],
      last,
    );

    expect(db.getAlert(occurrence.id)).toMatchObject({
      firstSeenAt: first,
      lastSeenAt: last,
      sourceTimestamp: last,
      messageSample: { ...sample, value: 13, capturedAt: last.toISOString() },
    });
    expect(
      db.listAlertEvents(occurrence.id).map((event) => event.eventType),
    ).toEqual(["raised"]);
    expect(db.listDeliveries()).toHaveLength(1);
  });

  it("resets all stored data and re-initializes the schema", () => {
    const db = database();
    const occurrence = db.ingest(active(), ["ntfy"])!;
    db.setWakeDue(occurrence.id, new Date("2026-01-01T00:10:00Z"));
    db.setPolicy(occurrence.definitionId, {
      enabled: true,
      oneTime: false,
      minimumSeverity: "warn",
      connectivity: { mode: "queue" },
      activationDelaySeconds: 0,
      notifierIds: ["ntfy"],
      overrideFields: ["enabled"],
    });

    db.reset();

    expect(db.schemaVersion()).toBe(6);
    expect(db.listDefinitions()).toEqual([]);
    expect(db.listOccurrences()).toEqual([]);
    expect(db.listDeliveries()).toEqual([]);
    expect(db.listWakeRequests()).toEqual([]);
    expect(db.ingest(active(), [])).toMatchObject({ occurrenceNumber: 1 });
  });

  it("persists activation deadlines across restart and promotes once", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-storage-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const firstDb = new AlertDatabase(filename);
    const startedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = firstDb.ingest(
      active(),
      ["ntfy", "discord"],
      startedAt,
      {
        activationDelaySeconds: 60,
      },
    )!;
    expect(firstDb.listDeliveries()).toEqual([]);
    expect(firstDb.nextActivationDueAt()).toEqual(
      new Date("2026-01-01T00:01:00Z"),
    );
    firstDb.close();

    const restarted = new AlertDatabase(filename);
    databases.push(restarted);
    expect(
      restarted.processDueActivations(new Date("2026-01-01T00:00:59Z")),
    ).toEqual([]);
    expect(
      restarted.processDueActivations(new Date("2026-01-01T00:01:00Z"))[0].id,
    ).toBe(occurrence.id);
    expect(restarted.listDeliveries()).toHaveLength(2);
    expect(
      restarted.processDueActivations(new Date("2026-01-01T00:02:00Z")),
    ).toEqual([]);
    expect(
      restarted.listAlertEvents(occurrence.id).map((event) => event.eventType),
    ).toEqual(["raised", "activation_eligible"]);
  });

  it("suppresses a pending activation that clears before its deadline", () => {
    const db = database();
    const occurrence = db.ingest(
      active(),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
      {
        activationDelaySeconds: 60,
      },
    )!;
    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["ntfy"],
      new Date("2026-01-01T00:00:30Z"),
    );
    expect(db.getAlert(occurrence.id).activationState).toBe("suppressed");
    expect(db.nextActivationDueAt()).toBeUndefined();
    expect(db.processDueActivations(new Date("2026-01-01T00:02:00Z"))).toEqual(
      [],
    );
    expect(db.listDeliveries()).toEqual([]);
  });

  it("creates a PagerDuty resolve after an accepted trigger and only once", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const clearedAt = new Date("2026-01-01T00:01:00Z");
    const occurrence = db.ingest(active(), ["pagerduty"], raisedAt, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = db.listDeliveries()[0];

    expect(trigger.operation).toBe("trigger");
    expect(db.claimDelivery(trigger.id, raisedAt)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup", raisedAt);

    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      clearedAt,
      { resolvingNotifierIds: ["pagerduty"] },
    );
    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      new Date("2026-01-01T00:02:00Z"),
      { resolvingNotifierIds: ["pagerduty"] },
    );

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
      { operation: "resolve", state: "pending", attemptCount: 0 },
    ]);
  });

  it("creates one PagerDuty acknowledgement after an accepted trigger", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const acknowledgedAt = new Date("2026-01-01T00:01:00Z");
    const occurrence = db.ingest(active(), ["pagerduty"], raisedAt, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = db.listDeliveries()[0];
    expect(db.claimDelivery(trigger.id, raisedAt)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup", raisedAt);

    db.ingest(active({ acknowledged: true }), ["pagerduty"], acknowledgedAt, {
      resolvingNotifierIds: ["pagerduty"],
    });
    db.ingest(active({ acknowledged: true }), ["pagerduty"], acknowledgedAt, {
      resolvingNotifierIds: ["pagerduty"],
    });

    expect(db.getAlert(occurrence.id).acknowledgedAt).toEqual(acknowledgedAt);
    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
      { operation: "acknowledge", state: "pending", attemptCount: 0 },
    ]);
  });

  it("forwards an existing acknowledgement after each repeated PagerDuty trigger", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(
      active({ acknowledged: true }),
      ["pagerduty"],
      raisedAt,
      {
        resolvingNotifierIds: ["pagerduty"],
        notifierRepeatIntervals: { pagerduty: 60 },
      },
    )!;
    const firstTrigger = db.listDeliveriesForAlert(occurrence.id)[0];
    expect(db.claimDelivery(firstTrigger.id, raisedAt)).toBe(true);
    db.recordDeliverySuccess(firstTrigger.id, "pd-dedup", raisedAt);

    expect(db.processDueRepeats(new Date("2026-01-01T00:01:00Z"))).toBe(1);
    const secondTrigger = db
      .listDeliveriesForAlert(occurrence.id)
      .find(
        (delivery) => delivery.operation === "trigger" && delivery.cycle === 2,
      )!;
    expect(db.claimDelivery(secondTrigger.id)).toBe(true);
    db.recordDeliverySuccess(
      secondTrigger.id,
      "pd-dedup",
      new Date("2026-01-01T00:01:01Z"),
    );

    expect(
      db
        .listDeliveriesForAlert(occurrence.id)
        .filter((delivery) => delivery.operation === "acknowledge")
        .map((delivery) => delivery.cycle),
    ).toEqual([1, 2]);
  });

  it("announces a Wyoming clear without creating an acknowledgement delivery", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(active(), ["speech"], raisedAt, {
      resolvingNotifierIds: ["speech"],
      acknowledgingNotifierIds: [],
      speechTemplate: "{name}: {message}",
    })!;
    const trigger = db.listDeliveries()[0];
    expect(db.getAlert(occurrence.id).speechTemplate).toBe("{name}: {message}");
    expect(db.claimDelivery(trigger.id, raisedAt)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "salon", raisedAt);

    db.acknowledgeAlert(occurrence.id, new Date("2026-01-01T00:01:00Z"));
    expect(db.listDeliveriesForAlert(occurrence.id)).toHaveLength(1);

    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["speech"],
      new Date("2026-01-01T00:02:00Z"),
      {
        resolvingNotifierIds: ["speech"],
        acknowledgingNotifierIds: [],
      },
    );
    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
      { operation: "resolve", state: "pending" },
    ]);
  });

  it("defers PagerDuty acknowledgement until its trigger is accepted", () => {
    const db = database();
    const occurrence = db.ingest(
      active({ acknowledged: true }),
      ["pagerduty"],
      new Date("2026-01-01T00:00:00Z"),
      { resolvingNotifierIds: ["pagerduty"] },
    )!;
    const trigger = db.listDeliveries()[0];
    expect(db.listDeliveriesForAlert(occurrence.id)).toHaveLength(1);

    expect(db.claimDelivery(trigger.id)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup");

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
      { operation: "acknowledge", state: "pending" },
    ]);
  });

  it("defers PagerDuty resolve until a trigger is accepted", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(active(), ["pagerduty"], raisedAt, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = db.listDeliveries()[0];

    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      new Date("2026-01-01T00:01:00Z"),
      { resolvingNotifierIds: ["pagerduty"] },
    );
    expect(db.listDeliveriesForAlert(occurrence.id)).toHaveLength(1);

    expect(db.claimDelivery(trigger.id, new Date("2026-01-01T00:02:00Z"))).toBe(
      true,
    );
    db.recordDeliverySuccess(
      trigger.id,
      "pd-dedup",
      new Date("2026-01-01T00:02:01Z"),
    );

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
      { operation: "resolve", state: "pending" },
    ]);
  });

  it("does not resolve PagerDuty when its trigger was not accepted", () => {
    const db = database();
    const occurrence = db.ingest(active(), ["pagerduty"], undefined, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = db.listDeliveries()[0];
    expect(db.claimDelivery(trigger.id)).toBe(true);
    db.recordDeliveryFailure(trigger.id, "HTTP_400", "Rejected", false);

    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      new Date(),
      { resolvingNotifierIds: ["pagerduty"] },
    );

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "failed_terminal" },
    ]);
  });

  it("retries PagerDuty resolve independently from its delivered trigger", () => {
    const db = database();
    const occurrence = db.ingest(active(), ["pagerduty"], undefined, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = db.listDeliveries()[0];
    expect(db.claimDelivery(trigger.id)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup");
    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      new Date(),
      { resolvingNotifierIds: ["pagerduty"] },
    );
    const resolve = db
      .listDeliveriesForAlert(occurrence.id)
      .find((item) => item.operation === "resolve")!;

    expect(db.claimDelivery(resolve.id)).toBe(true);
    db.recordDeliveryFailure(
      resolve.id,
      "HTTP_503",
      "Unavailable",
      true,
      new Date("2026-01-01T00:10:00Z"),
    );

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered", attemptCount: 1 },
      {
        operation: "resolve",
        state: "failed_retryable",
        attemptCount: 1,
        lastErrorCode: "HTTP_503",
      },
    ]);
  });

  it("creates a new delivery cycle for every alert state change", () => {
    const db = database();
    const options = {
      resolvingNotifierIds: ["ntfy"],
      notifierMinimumSeverities: { ntfy: "alert" as const },
    };
    const occurrence = db.ingest(
      active({ severity: "alert", message: "Initial alert" }),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
      options,
    )!;
    const first = db.listDeliveriesForAlert(occurrence.id)[0];
    expect(first).toMatchObject({
      operation: "trigger",
      cycle: 1,
      state: "pending",
      alertSnapshot: {
        state: "active",
        severity: "alert",
        message: "Initial alert",
      },
    });

    db.ingest(
      active({ severity: "alarm", message: "Escalated" }),
      ["ntfy"],
      new Date("2026-01-01T00:01:00Z"),
      options,
    );
    const second = db
      .listDeliveriesForAlert(occurrence.id)
      .find((delivery) => delivery.cycle === 2)!;
    expect(second).toMatchObject({
      operation: "trigger",
      state: "pending",
      alertSnapshot: {
        state: "active",
        severity: "alarm",
        message: "Escalated",
      },
    });
    expect(
      db.queryDeliveries(10).items.find((delivery) => delivery.id === first.id),
    ).toMatchObject({ alert: { severity: "alert", message: "Initial alert" } });
    expect(
      db
        .queryDeliveries(10)
        .items.find((delivery) => delivery.id === second.id),
    ).toMatchObject({ alert: { severity: "alarm", message: "Escalated" } });
    expect(db.claimDelivery(first.id)).toBe(true);
    db.recordDeliverySuccess(first.id);
    expect(db.claimDelivery(second.id)).toBe(true);
    db.recordDeliverySuccess(second.id);

    db.ingest(
      active({ severity: "alarm", message: "Message-only update" }),
      ["ntfy"],
      new Date("2026-01-01T00:02:00Z"),
      options,
    );
    expect(
      db
        .listDeliveriesForAlert(occurrence.id)
        .filter((delivery) => delivery.operation === "trigger"),
    ).toHaveLength(2);

    db.ingest(
      active({ severity: "warn", message: "De-escalated" }),
      ["ntfy"],
      new Date("2026-01-01T00:03:00Z"),
      options,
    );
    const third = db
      .listDeliveriesForAlert(occurrence.id)
      .find((delivery) => delivery.cycle === 3)!;
    expect(third).toMatchObject({ operation: "trigger", state: "pending" });
    expect(db.claimDelivery(third.id)).toBe(true);
    db.recordDeliverySuccess(third.id);

    db.ingest(
      active({ state: "cleared", severity: "normal", message: "Recovered" }),
      ["ntfy"],
      new Date("2026-01-01T00:04:00Z"),
      options,
    );
    expect(
      db
        .listDeliveriesForAlert(occurrence.id)
        .filter((delivery) => delivery.operation === "resolve"),
    ).toMatchObject([{ state: "pending" }]);
  });

  it("recovers a pending PagerDuty resolve after restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-pagerduty-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const first = new AlertDatabase(filename);
    const occurrence = first.ingest(active(), ["pagerduty"], undefined, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = first.listDeliveries()[0];
    expect(first.claimDelivery(trigger.id)).toBe(true);
    first.recordDeliverySuccess(trigger.id, "pd-dedup");
    first.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      new Date(),
      { resolvingNotifierIds: ["pagerduty"] },
    );
    first.close();

    const restarted = new AlertDatabase(filename);
    databases.push(restarted);
    expect(restarted.listDueDeliveries()).toMatchObject([
      {
        alertId: occurrence.id,
        transportInstanceId: "pagerduty",
        operation: "resolve",
        state: "pending",
      },
    ]);
  });

  it("reconciles existing deliveries when a notifier supports resolution", () => {
    const db = database();
    const occurrence = db.ingest(active(), ["pagerduty"])!;
    const legacyDelivery = db.listDeliveries()[0];
    expect(legacyDelivery.operation).toBe("notify");
    expect(db.claimDelivery(legacyDelivery.id)).toBe(true);
    db.recordDeliverySuccess(legacyDelivery.id, "pd-dedup");
    db.ingest(active({ state: "cleared", severity: "normal" }), ["pagerduty"]);

    db.configureResolvingNotifiers(["pagerduty"]);

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
      { operation: "resolve", state: "pending" },
    ]);
  });

  it("starts the delay when an occurrence rises above its snapshotted threshold", () => {
    const db = database();
    const started = db.ingest(
      active({ severity: "warn" }),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
      {
        activationDelaySeconds: 60,
        minimumSeverity: "alarm",
        oneTime: true,
      },
    )!;
    expect(started.activationState).toBe("suppressed");
    expect(started.oneTime).toBe(true);

    const escalated = db.ingest(
      active({ severity: "alarm" }),
      ["discord"],
      new Date("2026-01-01T00:00:30Z"),
      {
        activationDelaySeconds: 0,
        minimumSeverity: "warn",
      },
    )!;
    expect(escalated.activationState).toBe("pending");
    expect(escalated.activationDueAt).toEqual(new Date("2026-01-01T00:01:30Z"));
    expect(escalated.minimumSeverity).toBe("alarm");
    expect(escalated.oneTime).toBe(true);

    db.processDueActivations(new Date("2026-01-01T00:01:30Z"));
    expect(db.listDeliveries()).toMatchObject([
      { transportInstanceId: "ntfy" },
    ]);
  });

  it("snapshots notifier severity floors and adds delivery on escalation", () => {
    const db = database();
    const occurrence = db.ingest(
      active({ severity: "warn" }),
      ["ntfy", "pd"],
      undefined,
      {
        minimumSeverity: "warn",
        notifierMinimumSeverities: { ntfy: "warn", pd: "alarm" },
      },
    )!;
    expect(db.listDeliveries()).toMatchObject([
      { alertId: occurrence.id, transportInstanceId: "ntfy" },
    ]);

    db.ingest(active({ severity: "alarm" }), ["different-policy"], undefined, {
      minimumSeverity: "normal",
      notifierMinimumSeverities: { "different-policy": "normal" },
    });
    expect(
      db.listDeliveries().map((delivery) => delivery.transportInstanceId),
    ).toEqual(["ntfy", "ntfy", "pd"]);
  });

  it("keeps alert below a warn delivery threshold", () => {
    const db = database();
    const occurrence = db.ingest(
      active({ severity: "alert" }),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
      {
        minimumSeverity: "warn",
        notifierMinimumSeverities: { ntfy: "warn" },
      },
    )!;

    expect(occurrence.activationState).toBe("suppressed");
    expect(db.listDeliveries()).toEqual([]);

    const escalated = db.ingest(
      active({ severity: "warn" }),
      ["ntfy"],
      new Date("2026-01-01T00:01:00Z"),
      {
        minimumSeverity: "warn",
        notifierMinimumSeverities: { ntfy: "warn" },
      },
    )!;

    expect(escalated.activationState).toBe("eligible");
    expect(escalated.maxSeverity).toBe("warn");
    expect(db.listDeliveries()).toMatchObject([
      {
        transportInstanceId: "ntfy",
        alertSnapshot: { severity: "warn" },
      },
    ]);
  });

  it("cancels a pending delay when severity drops below its threshold", () => {
    const db = database();
    const occurrence = db.ingest(
      active({ severity: "alarm" }),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
      { activationDelaySeconds: 60, minimumSeverity: "alarm" },
    )!;
    db.ingest(
      active({ severity: "warn" }),
      ["ntfy"],
      new Date("2026-01-01T00:00:30Z"),
      { activationDelaySeconds: 0, minimumSeverity: "normal" },
    );

    expect(db.getAlert(occurrence.id).activationState).toBe("suppressed");
    expect(db.nextActivationDueAt()).toBeUndefined();
    expect(db.processDueActivations(new Date("2026-01-01T00:02:00Z"))).toEqual(
      [],
    );
    expect(db.listDeliveries()).toEqual([]);
  });

  it("stores per-service repeat overrides, filtered pages, and delivery attempts", () => {
    const db = database();
    db.upsertDefinition({
      id: "anchor-alert",
      sourceType: "recognized",
      pathPattern: "notifications.navigation.anchor",
      name: "Anchor",
    });
    const policy = db.setPolicy("anchor-alert", {
      enabled: true,
      oneTime: false,
      minimumSeverity: "warn",
      connectivity: { mode: "queue" },
      activationDelaySeconds: 0,
      notifierIds: ["ntfy"],
      notifierRepeatOverrides: { ntfy: 60 },
      soundEnabled: true,
      soundId: "anchor-bell",
      speechEnabled: false,
      overrideFields: [
        "notifierIds",
        "soundEnabled",
        "soundId",
        "speechEnabled",
      ],
    });
    expect(policy.notifierRepeatOverrides).toEqual({ ntfy: 60 });
    expect(policy).toMatchObject({
      soundEnabled: true,
      soundId: "anchor-bell",
      speechEnabled: false,
    });

    const first = db.ingest(
      active(),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
      {
        definitionId: "anchor-alert",
        notifierRepeatIntervals: { ntfy: 60 },
        soundEnabled: true,
        soundId: "anchor-bell",
        speechEnabled: false,
        speechMinimumSeverity: "alarm",
      },
    )!;
    expect(first).toMatchObject({
      soundEnabled: true,
      soundId: "anchor-bell",
      speechEnabled: false,
      speechMinimumSeverity: "alarm",
    });
    const second = db.ingest(
      active(),
      ["ntfy"],
      new Date("2026-01-01T00:01:00Z"),
      {
        definitionId: "anchor-alert",
        notifierRepeatIntervals: { ntfy: 60 },
      },
    )!;
    expect(second.id).toBe(first.id);
    expect(
      db.queryOccurrences({ definitionId: "anchor-alert", limit: 1 }),
    ).toMatchObject({
      items: [{ id: first.id }],
      nextCursor: undefined,
    });

    const delivery = db.listDeliveries()[0];
    expect(
      db.claimDelivery(delivery.id, new Date("2026-01-01T00:02:00Z")),
    ).toBe(true);
    expect(
      db.claimDelivery(delivery.id, new Date("2026-01-01T00:02:01Z")),
    ).toBe(false);
    db.recordDeliveryFailure(
      delivery.id,
      "TIMEOUT",
      "timed out",
      true,
      new Date("2026-01-01T00:03:00Z"),
      new Date("2026-01-01T00:02:10Z"),
    );
    expect(db.listDeliveryAttempts(delivery.id)).toMatchObject([
      {
        attemptNumber: 1,
        outcome: "failed_retryable",
        errorCode: "TIMEOUT",
      },
    ]);
  });

  it("schedules repeat deliveries independently after each service succeeds", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(active(), ["ntfy", "backup"], raisedAt, {
      notifierRepeatIntervals: { ntfy: 60, backup: 120 },
    })!;
    const initial = db.listDeliveries();
    expect(initial).toHaveLength(2);
    for (const delivery of initial) {
      expect(db.claimDelivery(delivery.id, raisedAt)).toBe(true);
      db.recordDeliverySuccess(delivery.id, undefined, raisedAt);
    }

    expect(db.nextDeliveryDueAt()).toEqual(new Date("2026-01-01T00:01:00Z"));
    expect(db.processDueRepeats(new Date("2026-01-01T00:00:59Z"))).toBe(0);
    expect(db.processDueRepeats(new Date("2026-01-01T00:01:00Z"))).toBe(1);
    expect(
      db
        .listDeliveries()
        .filter((delivery) => delivery.alertId === occurrence.id)
        .map((delivery) => [delivery.transportInstanceId, delivery.cycle]),
    ).toEqual(
      expect.arrayContaining([
        ["ntfy", 1],
        ["backup", 1],
        ["ntfy", 2],
      ]),
    );

    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      [],
      new Date("2026-01-01T00:01:30Z"),
    );
    expect(db.processDueRepeats(new Date("2026-01-01T00:02:00Z"))).toBe(0);
  });

  it("recovers a scheduled service repeat after restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-repeat-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const first = new AlertDatabase(filename);
    const deliveredAt = new Date("2026-01-01T00:00:00Z");
    first.ingest(active(), ["ntfy"], deliveredAt, {
      notifierRepeatIntervals: { ntfy: 60 },
    });
    const initial = first.listDeliveries()[0];
    expect(first.claimDelivery(initial.id, deliveredAt)).toBe(true);
    first.recordDeliverySuccess(initial.id, undefined, deliveredAt);
    first.close();

    const restarted = new AlertDatabase(filename);
    databases.push(restarted);
    expect(restarted.nextDeliveryDueAt()).toEqual(
      new Date("2026-01-01T00:01:00Z"),
    );
    expect(restarted.processDueRepeats(new Date("2026-01-01T00:01:00Z"))).toBe(
      1,
    );
    expect(
      restarted.listDeliveries().map((delivery) => delivery.cycle),
    ).toEqual([1, 2]);
  });

  it("preserves source time separately from local receipt time", () => {
    const db = database();
    const sourceTimestamp = new Date("2025-12-31T23:59:30Z");
    const receivedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(active({ sourceTimestamp }), [], receivedAt)!;
    expect(occurrence.sourceTimestamp).toEqual(sourceTimestamp);
    expect(occurrence.receivedAt).toEqual(receivedAt);
  });

  it("filters history by exact path and source with a stable cursor", () => {
    const db = database();
    const first = db.ingest(
      active({
        sourceKey: "notifications.test@gps.one",
        path: "notifications.test",
        source: "gps.one",
      }),
      [],
      new Date("2026-01-01T00:00:00Z"),
    )!;
    db.ingest(
      active({
        sourceKey: "notifications.test@gps.one",
        path: "notifications.test",
        source: "gps.one",
        state: "cleared",
        severity: "normal",
      }),
      [],
      new Date("2026-01-01T00:01:00Z"),
    );
    const second = db.ingest(
      active({
        sourceKey: "notifications.test@gps.one",
        path: "notifications.test",
        source: "gps.one",
      }),
      [],
      new Date("2026-01-01T00:02:00Z"),
    )!;
    db.ingest(
      active({
        sourceKey: "notifications.test@gps.two",
        path: "notifications.test",
        source: "gps.two",
      }),
      [],
      new Date("2026-01-01T00:03:00Z"),
    );

    const page = db.queryOccurrences({
      path: "notifications.test",
      source: "gps.one",
      limit: 1,
    });
    expect(page).toMatchObject({
      items: [{ id: second.id, source: "gps.one" }],
      nextCursor: second.id,
    });
    expect(
      db.queryOccurrences({
        path: "notifications.test",
        source: "gps.one",
        cursor: page.nextCursor,
        limit: 1,
      }).items,
    ).toMatchObject([{ id: first.id }]);
    expect(
      db.queryOccurrences({ path: "notifications.test", source: "gps.two" })
        .items,
    ).toHaveLength(1);
  });

  it("returns the latest five occurrences for one alert definition", () => {
    const db = database();
    const sourceKey = "notifications.test@gps.repeat";
    for (let index = 0; index < 6; index += 1) {
      const raisedAt = new Date(Date.UTC(2026, 0, 1, 0, index * 2));
      db.ingest(
        active({
          sourceKey,
          path: "notifications.test",
          source: "gps.repeat",
        }),
        [],
        raisedAt,
      );
      db.ingest(
        active({
          sourceKey,
          path: "notifications.test",
          source: "gps.repeat",
          state: "cleared",
          severity: "normal",
        }),
        [],
        new Date(raisedAt.getTime() + 60_000),
      );
    }

    const page = db.queryOccurrences({
      definitionId: `recognized:${sourceKey}`,
      limit: 5,
    });
    expect(page.items.map((item) => item.occurrenceNumber)).toEqual([
      6, 5, 4, 3, 2,
    ]);
    expect(page.nextCursor).toBe(page.items[4].id);
  });

  it("pages global alert events with occurrence context and no delivery data", () => {
    const db = database();
    const sourceKey = "notifications.test@gps.history";
    const first = db.ingest(
      active({
        sourceKey,
        path: "notifications.test",
        source: "gps.history",
        severity: "warn",
        message: "Getting warm",
      }),
      ["ntfy"],
      new Date("2026-01-01T00:00:00Z"),
    )!;
    db.ingest(
      active({
        sourceKey,
        path: "notifications.test",
        source: "gps.history",
        severity: "alarm",
        message: "Too hot",
      }),
      ["ntfy"],
      new Date("2026-01-01T00:01:00Z"),
    );
    db.ingest(
      active({
        sourceKey,
        path: "notifications.test",
        source: "gps.history",
        state: "cleared",
        severity: "normal",
      }),
      ["ntfy"],
      new Date("2026-01-01T00:02:00Z"),
    );

    const page = db.queryAlertHistory({
      definitionId: first.definitionId,
      source: "gps.history",
      limit: 2,
    });
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      alertId: first.id,
      definitionId: first.definitionId,
      name: "notifications.test",
      path: "notifications.test",
      source: "gps.history",
      eventType: "cleared",
    });
    expect(page.items[0]).not.toHaveProperty("deliveries");
    expect(page.nextCursor).toBe(String(page.items[1].id));

    const next = db.queryAlertHistory({
      definitionId: first.definitionId,
      source: "gps.history",
      cursor: page.nextCursor,
      limit: 2,
    });
    expect(next.items.map((item) => item.eventType)).toEqual([
      "severity_changed",
      "raised",
    ]);
    expect(
      db.queryAlertHistory({ eventType: "severity_changed" }).items,
    ).toMatchObject([{ severity: "alarm" }]);
  });

  it("removes an inactive stored alert and all definition-owned data", () => {
    const db = database();
    const occurrence = db.ingest(active(), ["ntfy"])!;
    const definitionId = occurrence.definitionId!;
    db.setPolicy(definitionId, {
      enabled: true,
      notifierIds: ["ntfy"],
      overrideFields: ["enabled", "notifierIds"],
    });
    db.setWakeDue(occurrence.id, new Date("2026-01-01T00:10:00Z"));
    const delivery = db.listDeliveries()[0];
    expect(db.claimDelivery(delivery.id)).toBe(true);
    db.recordDeliverySuccess(delivery.id, "remote-id");

    expect(db.deleteDefinition(definitionId)).toBe("active");

    db.ingest(active({ state: "cleared", severity: "normal" }), []);
    expect(db.deleteDefinition(definitionId)).toBe("deleted");
    expect(db.listOccurrences()).toEqual([]);
    expect(db.listDefinitions()).toEqual([]);
    expect(db.listDeliveries()).toEqual([]);
    expect(db.listAlertEvents()).toEqual([]);
    expect(db.listWakeRequests()).toEqual([]);
    expect(() =>
      db.recordDeliverySuccess(delivery.id, "late-result"),
    ).not.toThrow();
    for (const table of [
      "alert_policies",
      "alert_policy_notifiers",
      "occurrence_notifiers",
      "occurrence_notifier_thresholds",
      "deliveries",
      "delivery_attempts",
    ]) {
      const row = db.db
        .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
        .get() as {
        count: number;
      };
      expect(Number(row.count), table).toBe(0);
    }
    expect(db.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("also removes inactive definitions sourced from Signal K metadata", () => {
    const db = database();
    db.upsertDefinition({
      id: "zone:anchor",
      sourceType: "zone",
      pathPattern: "notifications.navigation.anchor",
      name: "Anchor",
    });
    expect(db.deleteDefinition("zone:anchor")).toBe("deleted");
    expect(db.listDefinitions()).toEqual([]);
  });

  it("does not rewrite an unchanged definition during discovery refresh", () => {
    const db = database();
    const definition = {
      id: "zone:anchor",
      sourceType: "zone" as const,
      pathPattern: "notifications.navigation.anchor",
      name: "Anchor",
      metadata: { description: "Anchor alarm" },
    };

    db.upsertDefinition(definition, new Date("2026-01-01T00:00:00Z"));
    const unchanged = db.upsertDefinition(
      definition,
      new Date("2026-01-01T00:05:00Z"),
    );

    expect(unchanged.updatedAt).toEqual(new Date("2026-01-01T00:00:00Z"));
  });

  it("prunes only old completed occurrences without unfinished work", () => {
    const db = database();
    const old = new Date("2025-01-01T00:00:00Z");
    const clear = new Date("2025-01-01T00:01:00Z");
    const cutoff = new Date("2026-01-01T00:00:00Z");

    const removable = db.ingest(active({ sourceKey: "removable" }), [], old)!;
    db.ingest(
      active({ sourceKey: "removable", state: "cleared", severity: "normal" }),
      [],
      clear,
    );
    const activeOccurrence = db.ingest(
      active({ sourceKey: "still-active" }),
      [],
      old,
    )!;
    const pending = db.ingest(
      active({ sourceKey: "pending-delivery" }),
      ["ntfy"],
      old,
    )!;
    db.ingest(
      active({
        sourceKey: "pending-delivery",
        state: "cleared",
        severity: "normal",
      }),
      [],
      clear,
    );
    expect(db.retentionStatus(cutoff).eligibleOccurrences).toBe(1);
    expect(db.pruneOccurrences(cutoff, 10)).toEqual([removable.id]);
    expect(
      db
        .listOccurrences()
        .map((item) => item.id)
        .sort(),
    ).toEqual([activeOccurrence.id, pending.id].sort());
    expect(db.listDefinitions()).toHaveLength(3);
    expect(db.listDeliveries()).toHaveLength(1);
    expect(db.retentionStatus(cutoff).eligibleOccurrences).toBe(0);
  });

  it("bounds dashboard delivery reads and prioritizes unfinished work", () => {
    const db = database();
    const completed = db.ingest(active({ sourceKey: "completed-delivery" }), [
      "ntfy",
    ])!;
    const completedDelivery = db.listDeliveries()[0];
    expect(db.claimDelivery(completedDelivery.id)).toBe(true);
    db.recordDeliverySuccess(completedDelivery.id);
    const pending = db.ingest(active({ sourceKey: "pending-delivery" }), [
      "ntfy",
    ])!;

    expect(db.listRecentDeliveries(1)).toMatchObject([
      {
        alertId: pending.id,
        state: "pending",
        alert: { occurrenceId: pending.id, path: pending.path },
      },
    ]);
    const firstPage = db.queryDeliveries(1);
    expect(firstPage.total).toBe(2);
    expect(firstPage.nextCursor).toBe(firstPage.items[0].id);
    const secondPage = db.queryDeliveries(1, firstPage.nextCursor);
    expect(secondPage.total).toBe(2);
    expect(secondPage.items[0]).toMatchObject({
      alertId: completed.id,
      state: "delivered",
    });
    expect(db.listDeliveries()).toHaveLength(2);
    expect(completed.id).not.toBe(pending.id);
  });

  it("pages delivery attempts chronologically and retries one failed delivery", () => {
    const db = database();
    db.ingest(active({ sourceKey: "retry-one" }), ["ntfy"]);
    const delivery = db.listDeliveries()[0];
    expect(delivery.createdAt).toBeInstanceOf(Date);
    expect(db.getDelivery(delivery.id)?.id).toBe(delivery.id);

    expect(db.claimDelivery(delivery.id)).toBe(true);
    db.recordDeliveryFailure(
      delivery.id,
      "OFFLINE",
      "No network",
      true,
      new Date("2026-01-01T00:01:00Z"),
    );
    expect(db.retryDelivery(delivery.id)).toBe("scheduled");
    expect(db.claimDelivery(delivery.id)).toBe(true);
    db.recordDeliveryFailure(
      delivery.id,
      "DENIED",
      "Rejected",
      false,
      new Date("2026-01-01T00:02:00Z"),
    );

    const first = db.queryDeliveryAttempts(delivery.id, 1)!;
    expect(first.items).toMatchObject([
      { attemptNumber: 1, outcome: "failed_retryable" },
    ]);
    expect(first.nextCursor).toBe(String(first.items[0].id));
    expect(
      db.queryDeliveryAttempts(delivery.id, 1, first.nextCursor),
    ).toMatchObject({
      items: [{ attemptNumber: 2, outcome: "failed_terminal" }],
    });
    expect(db.retryDelivery(delivery.id)).toBe("scheduled");
    expect(db.retryDelivery(delivery.id)).toBe("not_retryable");
    expect(db.retryDelivery("missing")).toBe("not_found");
  });

  it("reports a service failure only after an attempt actually fails", () => {
    const db = database();
    db.ingest(active({ sourceKey: "health-in-flight" }), ["wyoming"]);
    const delivery = db.listDeliveries()[0];

    expect(db.claimDelivery(delivery.id)).toBe(true);
    expect(db.operationalStatus().services).toContainEqual(
      expect.objectContaining({
        id: "wyoming",
        pendingCount: 1,
        retryingFailureCount: 0,
      }),
    );

    db.recordDeliveryFailure(
      delivery.id,
      "WYOMING_ERROR",
      "Satellite unavailable",
      true,
      new Date("2026-01-01T00:01:00Z"),
    );
    expect(db.operationalStatus().services).toContainEqual(
      expect.objectContaining({
        id: "wyoming",
        retryingFailureCount: 1,
      }),
    );

    expect(db.retryDelivery(delivery.id)).toBe("scheduled");
    expect(db.claimDelivery(delivery.id)).toBe(true);
    expect(db.operationalStatus().services).toContainEqual(
      expect.objectContaining({
        id: "wyoming",
        retryingFailureCount: 1,
      }),
    );

    db.recordDeliverySuccess(delivery.id);
    expect(db.operationalStatus().services).toContainEqual(
      expect.objectContaining({
        id: "wyoming",
        pendingCount: 0,
        retryingFailureCount: 0,
      }),
    );
  });

  it("deletes only failed deliveries while retaining an audit event", () => {
    const db = database();
    const failedAlert = db.ingest(active({ sourceKey: "delete-failed" }), [
      "wyoming",
    ])!;
    const failed = db.listDeliveries()[0];
    expect(db.claimDelivery(failed.id)).toBe(true);
    db.recordDeliveryFailure(
      failed.id,
      "WYOMING_FAILED",
      'unknown sound "missing"',
      true,
      new Date("2026-01-01T00:30:00Z"),
    );
    expect(db.operationalStatus().services).toContainEqual(
      expect.objectContaining({
        id: "wyoming",
        retryingFailureCount: 1,
        terminalFailureCount: 0,
      }),
    );
    db.setWakeDue(failedAlert.id, new Date("2026-01-01T00:10:00Z"));
    expect(db.operationalStatus().pendingWakeCount).toBe(1);

    expect(db.deleteFailedDelivery(failed.id)).toBe("deleted");
    expect(db.getDelivery(failed.id)).toBeUndefined();
    expect(db.queryDeliveryAttempts(failed.id, 10)).toBeUndefined();
    expect(db.operationalStatus().pendingWakeCount).toBe(0);
    expect(db.listAlertEvents(failedAlert.id)).toContainEqual(
      expect.objectContaining({
        eventType: "delivery_deleted",
        payload: expect.objectContaining({
          deliveryId: failed.id,
          service: "wyoming",
          attempts: 1,
          lastErrorCode: "WYOMING_FAILED",
        }),
      }),
    );

    db.ingest(active({ sourceKey: "keep-pending" }), ["ntfy"]);
    const pending = db
      .listDeliveries()
      .find((delivery) => delivery.transportInstanceId === "ntfy")!;
    expect(db.deleteFailedDelivery(pending.id)).toBe("not_failed");
    expect(db.deleteFailedDelivery("missing")).toBe("not_found");

    db.ingest(active({ sourceKey: "delete-terminal" }), ["discord"]);
    const terminal = db
      .listDeliveries()
      .find((delivery) => delivery.transportInstanceId === "discord")!;
    expect(db.claimDelivery(terminal.id)).toBe(true);
    db.recordDeliveryFailure(terminal.id, "HTTP_401", "Unauthorized", false);
    expect(db.operationalStatus().services).toContainEqual(
      expect.objectContaining({
        id: "discord",
        retryingFailureCount: 0,
        terminalFailureCount: 1,
      }),
    );

    db.ingest(active({ sourceKey: "keep-delivered" }), ["telegram"]);
    const delivered = db
      .listDeliveries()
      .find((delivery) => delivery.transportInstanceId === "telegram")!;
    expect(db.claimDelivery(delivered.id)).toBe(true);
    db.recordDeliverySuccess(delivered.id);

    expect(db.deleteFailedDeliveries()).toBe(1);
    expect(db.getDelivery(terminal.id)).toBeUndefined();
    expect(db.getDelivery(pending.id)?.state).toBe("pending");
    expect(db.getDelivery(delivered.id)?.state).toBe("delivered");
  });
});

describe("legacy occurrences missing after restart", () => {
  const databases: AlertDatabase[] = [];

  afterEach(() => {
    for (const database of databases) database.close();
    databases.length = 0;
  });

  const database = () => {
    const result = new AlertDatabase();
    databases.push(result);
    return result;
  };

  it("closes only unseen legacy occurrences without fabricating recovery", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const closedAt = new Date("2026-01-02T00:00:00Z");
    const stale = db.ingest(
      active({ sourceKey: "notifications.stale@fixture" }),
      ["pagerduty"],
      raisedAt,
      { resolvingNotifierIds: ["pagerduty"] },
    )!;
    const trigger = db.listDeliveriesForAlert(stale.id)[0];
    expect(db.claimDelivery(trigger.id, raisedAt)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup", raisedAt);
    db.setWakeDue(stale.id, raisedAt, raisedAt);
    const pending = db.ingest(
      active({ sourceKey: "notifications.pending@fixture" }),
      ["crew"],
      raisedAt,
    )!;
    const seen = db.ingest(
      active({ sourceKey: "notifications.seen@fixture" }),
      [],
      raisedAt,
    )!;
    const seenKeys = new Set(["notifications.seen@fixture"]);

    expect(
      db
        .closeUnseenLegacyOccurrences(seenKeys, closedAt)
        .sort((a, b) => a.sourceKey.localeCompare(b.sourceKey)),
    ).toEqual([
      { id: pending.id, sourceKey: "notifications.pending@fixture" },
      { id: stale.id, sourceKey: "notifications.stale@fixture" },
    ]);

    expect(db.getAlert(stale.id)).toMatchObject({
      currentState: "cleared",
      currentSeverity: "normal",
      maxSeverity: "alarm",
      clearedAt: closedAt,
    });
    expect(db.getAlert(seen.id).currentState).toBe("active");
    expect(db.listDeliveriesForAlert(stale.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
    ]);
    expect(db.listDeliveriesForAlert(pending.id)).toMatchObject([
      { operation: "notify", state: "pending" },
    ]);
    expect(db.listWakeRequests()).toEqual([]);
    expect(
      db
        .listAlertEvents(stale.id)
        .filter((event) => event.eventType === "missing_on_startup"),
    ).toMatchObject([{ payload: { reason: "unclassified" } }]);
    expect(
      db
        .listAlertEvents(stale.id)
        .some((event) => event.eventType === "cleared"),
    ).toBe(false);
    expect(db.closeUnseenLegacyOccurrences(seenKeys, closedAt)).toEqual([]);
  });

  it("suppresses a pending activation instead of delivering it later", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(active(), ["crew"], raisedAt, {
      activationDelaySeconds: 60,
    })!;
    expect(db.getAlert(occurrence.id).activationState).toBe("pending");

    db.closeUnseenLegacyOccurrences(
      new Set(),
      new Date("2026-01-01T00:00:30Z"),
    );

    expect(db.getAlert(occurrence.id).activationState).toBe("suppressed");
    expect(db.nextActivationDueAt()).toBeUndefined();
    expect(db.processDueActivations(new Date("2026-01-01T00:02:00Z"))).toEqual(
      [],
    );
    expect(db.listDeliveries()).toEqual([]);
  });

  it("keeps occurrences on excluded paths unchanged", () => {
    const db = database();
    const occurrence = db.ingest(
      active(),
      [],
      new Date("2026-01-01T00:00:00Z"),
    )!;

    expect(
      db.closeUnseenLegacyOccurrences(
        new Set(),
        new Date("2026-01-02T00:00:00Z"),
        (path) => path === "notifications.navigation.anchor",
      ),
    ).toEqual([]);
    expect(db.getAlert(occurrence.id).currentState).toBe("active");
  });

  it("leaves core occurrences to core reconciliation", () => {
    const db = database();
    const occurrence = db.ingest(
      normalizeCoreAlert(coreFixture()),
      [],
      new Date("2026-01-01T00:00:00Z"),
    )!;

    expect(db.closeUnseenLegacyOccurrences(new Set())).toEqual([]);
    expect(db.getAlert(occurrence.id).currentState).toBe("active");
  });

  it("does not resolve PagerDuty when a queued trigger delivers after the close", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const occurrence = db.ingest(active(), ["pagerduty"], raisedAt, {
      resolvingNotifierIds: ["pagerduty"],
    })!;
    const trigger = db.listDeliveriesForAlert(occurrence.id)[0];
    expect(trigger).toMatchObject({ operation: "trigger", state: "pending" });

    db.closeUnseenLegacyOccurrences(
      new Set(),
      new Date("2026-01-02T00:00:00Z"),
    );
    const deliveredAt = new Date("2026-01-02T00:00:05Z");
    expect(db.claimDelivery(trigger.id, deliveredAt)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup", deliveredAt);

    expect(db.listDeliveriesForAlert(occurrence.id)).toMatchObject([
      { operation: "trigger", state: "delivered" },
    ]);
  });

  it("does not resolve PagerDuty when notifiers are reconciled after a later restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "legacy-missing-"));
    try {
      const filename = join(directory, "alerts.sqlite");
      const raisedAt = new Date("2026-01-01T00:00:00Z");
      const first = new AlertDatabase(filename);
      const occurrence = first.ingest(active(), ["pagerduty"], raisedAt, {
        resolvingNotifierIds: ["pagerduty"],
      })!;
      const trigger = first.listDeliveriesForAlert(occurrence.id)[0];
      expect(first.claimDelivery(trigger.id, raisedAt)).toBe(true);
      first.recordDeliverySuccess(trigger.id, "pd-dedup", raisedAt);
      first.closeUnseenLegacyOccurrences(
        new Set(),
        new Date("2026-01-02T00:00:00Z"),
      );
      first.close();

      const restarted = new AlertDatabase(filename);
      databases.push(restarted);
      restarted.configureResolvingNotifiers(
        ["pagerduty"],
        new Date("2026-01-03T00:00:00Z"),
      );

      expect(restarted.listDeliveriesForAlert(occurrence.id)).toMatchObject([
        { operation: "trigger", state: "delivered" },
      ]);
      expect(restarted.listDueDeliveries()).toEqual([]);
    } finally {
      for (const database of databases.splice(0)) database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("still resolves PagerDuty when a later occurrence clears normally", () => {
    const db = database();
    const raisedAt = new Date("2026-01-01T00:00:00Z");
    const options = { resolvingNotifierIds: ["pagerduty"] };
    const missing = db.ingest(active(), ["pagerduty"], raisedAt, options)!;
    db.closeUnseenLegacyOccurrences(
      new Set(),
      new Date("2026-01-02T00:00:00Z"),
    );
    const later = db.ingest(
      active(),
      ["pagerduty"],
      new Date("2026-01-02T00:01:00Z"),
      options,
    )!;
    expect(later.id).not.toBe(missing.id);
    const trigger = db
      .listDeliveriesForAlert(later.id)
      .find((delivery) => delivery.operation === "trigger")!;
    expect(db.claimDelivery(trigger.id)).toBe(true);
    db.recordDeliverySuccess(trigger.id, "pd-dedup-2");
    db.ingest(
      active({ state: "cleared", severity: "normal" }),
      ["pagerduty"],
      new Date("2026-01-02T00:02:00Z"),
      options,
    );

    expect(
      db
        .listDeliveriesForAlert(later.id)
        .filter((delivery) => delivery.operation === "resolve"),
    ).toMatchObject([{ state: "pending" }]);
  });
});
