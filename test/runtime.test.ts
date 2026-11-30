import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerAPI } from "@signalk/server-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertLifecycle } from "../src/alerts/lifecycle";
import { normalizeNotification } from "../src/alerts/normalize";
import { AlertPolicyResolver, pathDefinitionId } from "../src/alerts/policy";
import { AlertCenterRepository, Page } from "../src/api/routes";
import { AlertCenterRuntime } from "../src/runtime";
import {
  snapshotNotificationEntries,
  SignalKNotificationInput,
} from "../src/signalk/notifications";
import { AlertDatabase } from "../src/storage/db";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("AlertCenterRuntime", () => {
  const directories: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const directory of directories)
      rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  it("registers event metadata on each start and reports metadata failures without blocking controls", async () => {
    const directory = mkdtempSync(join(tmpdir(), "control-metadata-"));
    directories.push(directory);
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(),
      getSelfPath: vi.fn(),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setDefaultMetadata: vi.fn(async () => true),
      setPluginStatus: vi.fn(),
      subscriptionmanager: { subscribe: vi.fn() },
    };
    const runtime = new AlertCenterRuntime(app as unknown as ServerAPI);
    const paths = [
      "digital.alertCenter.quietHours.enabled",
      "digital.alertCenter.snooze.active",
      "digital.alertCenter.snooze.duration",
      "digital.alertCenter.snooze.startedAt",
      "digital.alertCenter.snooze.endsAt",
    ];
    try {
      for (let start = 0; start < 2; start++) {
        app.setDefaultMetadata.mockClear();
        runtime.start({});
        await flush();
        expect(app.setDefaultMetadata.mock.calls).toEqual(
          paths.map((path) => [path, { updateContract: "event" }]),
        );
        runtime.setSnooze(60);
        runtime.setQuietHoursEnabled(false);
        expect(app.setDefaultMetadata).toHaveBeenCalledTimes(5);
        await runtime.stop();
      }
      app.setDefaultMetadata.mockRejectedValueOnce(new Error("write failed"));
      runtime.start({});
      await flush();
      expect(app.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "Could not register Alert Center control metadata",
        ),
      );
      expect(() => runtime.setSnooze(0)).not.toThrow();
      expect(() => runtime.setQuietHoursEnabled(true)).not.toThrow();
    } finally {
      await runtime.stop();
    }
  });

  it("reports explicit normal per legacy source without creating occurrences or delivery work", async () => {
    const database = new AlertDatabase();
    const runtime = new AlertCenterRuntime({
      setPluginStatus: vi.fn(),
    } as unknown as ServerAPI);
    const internal = runtime as unknown as {
      database: AlertDatabase;
      policy: AlertPolicyResolver;
      repository(): AlertCenterRepository;
      ingestEntry(entry: SignalKNotificationInput): unknown;
    };
    internal.database = database;
    internal.policy = new AlertPolicyResolver(database, {});
    const path = "notifications.pump.health";
    const definition = () =>
      internal.repository().getDefinition(pathDefinitionId(path));
    const normal = { state: "normal" };
    try {
      for (const entry of snapshotNotificationEntries({
        pump: {
          health: {
            value: normal,
            $source: "a",
            values: { b: { value: normal } },
          },
        },
      }))
        internal.ingestEntry(entry);
      internal.ingestEntry({ path, source: "a", value: normal });
      internal.ingestEntry({ path, source: "a", value: null });
      expect(await definition()).toMatchObject({
        reportedNormal: true,
        fireCount: 0,
      });
      internal.ingestEntry({ path, source: "b", value: null });
      expect(await definition()).toMatchObject({
        reportedNormal: undefined,
        fireCount: 0,
      });
      expect(database.listOccurrences()).toHaveLength(0);
      expect(database.listDeliveries()).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it("builds the dashboard summary without historical or service aggregates", () => {
    const runtime = new AlertCenterRuntime({} as ServerAPI);
    const database = new AlertDatabase();
    const internals = runtime as unknown as { database: AlertDatabase };
    internals.database = database;
    const aggregates = [
      vi.spyOn(database, "alertStats"),
      vi.spyOn(database, "operationalStatus"),
      vi.spyOn(database, "definitionCount"),
    ];
    try {
      expect(runtime.summary()).toMatchObject({
        alerts: { pendingDelivery: 0, undeliveredDelivery: 0 },
        connectivity: { state: "OFF" },
      });
      for (const aggregate of aggregates)
        expect(aggregate).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it("rejects overlapping manual tests for the same service", async () => {
    let completeRequest: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            completeRequest = resolve;
          }),
      ),
    );
    const app = { debug: vi.fn(), error: vi.fn() } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    const internal = runtime as unknown as {
      config: object;
      testNotifier(id: string, operation: "send" | "resolve"): Promise<unknown>;
    };
    internal.config = {
      delivery: { requestTimeoutSeconds: 5 },
      notifiers: [
        {
          name: "Crew",
          type: "ntfy",
          server: "https://ntfy.example",
          topic: "boat",
        },
      ],
    };

    const first = internal.testNotifier("Crew", "send");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await expect(internal.testNotifier("Crew", "send")).resolves.toBe(
      "in_progress",
    );
    completeRequest?.(new Response(undefined, { status: 200 }));
    await expect(first).resolves.toMatchObject({ status: "success" });
  });

  it("resolves relative database paths inside the Signal K data directory", () => {
    const dataDirectory = join(tmpdir(), "signalk-data");
    const runtime = new AlertCenterRuntime({
      getDataDirPath: () => dataDirectory,
    } as unknown as ServerAPI);
    const databasePath = (
      runtime as unknown as {
        databasePath(options: { storage?: { path?: string } }): string;
      }
    ).databasePath.bind(runtime);
    const absolutePath = join(tmpdir(), "external-alerts.sqlite");

    expect(databasePath({})).toBe(join(dataDirectory, "alert-center.sqlite"));
    expect(databasePath({ storage: { path: "notifier/alerts.sqlite" } })).toBe(
      join(dataDirectory, "notifier/alerts.sqlite"),
    );
    expect(databasePath({ storage: { path: absolutePath } })).toBe(
      absolutePath,
    );
  });

  it("returns waiting deliveries to normal retries when Internet state is unavailable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-no-probe-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    const database = new AlertDatabase(filename);
    const lifecycle = new AlertLifecycle(database, ["crew"]);
    lifecycle.ingest({
      sourceKey: "notifications.offline.restart",
      path: "notifications.offline.restart",
      severity: "alarm",
      state: "active",
    });
    const delivery = database.listDueDeliveries()[0];
    database.waitForConnectivity(delivery.id);
    database.close();

    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      subscriptionmanager: {
        subscribe: (_command: unknown, unsubscribes: Array<() => void>) =>
          unsubscribes.push(vi.fn()),
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      storage: { path: filename },
      notifiers: [
        {
          name: "crew",
          type: "ntfy",
          server: "https://notify.invalid",
          topic: "test",
        },
      ],
    });
    try {
      const reopened = (runtime as unknown as { database: AlertDatabase })
        .database;
      expect(reopened.getDelivery(delivery.id)?.state).toBe("pending");
      expect(app.debug).toHaveBeenCalledWith(
        expect.stringContaining(
          "Internet state is unknown: returned 1 delivery(s)",
        ),
      );
    } finally {
      await runtime.stop();
    }
  });

  it("does not energize the connection switch until an Internet-state provider is observed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-wake-guard-"));
    directories.push(directory);
    let notificationSubscriber: ((delta: unknown) => void) | undefined;
    let internetSubscriber: ((delta: unknown) => void) | undefined;
    const putSelfPath = vi.fn(async () => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const switchPath = "electrical.switches.starlink.state";
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      getSelfPath: vi.fn((path: string) =>
        path === switchPath ? 0 : undefined,
      ),
      putSelfPath,
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      subscriptionmanager: {
        subscribe: (
          command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          const paths = (
            command as { subscribe?: Array<{ path?: string }> }
          ).subscribe?.map((item) => item.path);
          if (paths?.includes("network.internet.state"))
            internetSubscriber = callback;
          else notificationSubscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      notifiers: [
        {
          name: "Crew",
          type: "ntfy",
          server: "https://ntfy.example",
          topic: "boat",
        },
      ],
      defaults: {
        minSeverity: "normal",
        notifiers: ["Crew"],
        connectivity: { mode: "wake" },
      },
      connectivity: {
        enabled: true,
        switch: { path: switchPath, onValue: 1, offValue: 0 },
        bootTimeoutSeconds: 60,
        internetCheckIntervalSeconds: 60,
      },
    });
    try {
      notificationSubscriber?.({
        updates: [
          {
            $source: "fixture",
            values: [
              {
                path: "notifications.connection.required",
                value: { state: "alarm", message: "Connection required" },
              },
            ],
          },
        ],
      });

      const database = (runtime as unknown as { database: AlertDatabase })
        .database;
      await vi.waitFor(() =>
        expect(database.listWakeRequests()).toHaveLength(1),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(putSelfPath).not.toHaveBeenCalled();
      expect(runtime.status()).toMatchObject({
        health: {
          state: "degraded",
          reasons: expect.arrayContaining([
            expect.stringContaining("Automatic connection control is blocked"),
          ]),
        },
      });

      internetSubscriber?.({
        updates: [
          {
            $source: "signalk-internet.internet",
            values: [{ path: "network.internet.state", value: "offline" }],
          },
        ],
      });
      await vi.waitFor(() =>
        expect(putSelfPath).toHaveBeenCalledWith(switchPath, 1),
      );
    } finally {
      await runtime.stop();
    }
  });

  it("discovers zones and persists source-aware recurring occurrences", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-runtime-"));
    directories.push(directory);
    const filename = join(directory, "alerts.sqlite");
    let subscriber: ((delta: unknown) => void) | undefined;
    const self = {
      environment: {
        inside: {
          refrigerator: {
            temperature: {
              meta: {
                displayName: "Refrigerator temperature",
                description: "Data should be of type number.",
                zones: [{ upper: 281.15, state: "alarm" }],
              },
            },
          },
        },
      },
      notifications: {},
    };
    const getPath = vi.fn((path: string) =>
      path === "vessels.self.notifications" ? self.notifications : self,
    );
    const notificationStatus = {
      canAcknowledge: true,
      canSilence: true,
      acknowledged: false,
      silenced: false,
    };
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath,
      getSelfPath: (path: string) =>
        path === "notifications" ? self.notifications : self,
      notifications: {
        getId: vi.fn(() => ({
          value: { status: notificationStatus },
        })),
        acknowledge: vi.fn(() => {
          notificationStatus.acknowledged = true;
        }),
        silence: vi.fn(async () => {
          notificationStatus.silenced = true;
        }),
      },
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      subscriptionmanager: {
        subscribe: (
          _command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          subscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      storage: { path: filename },
      notifiers: [
        {
          name: "warning",
          type: "ntfy",
          server: "http://127.0.0.1:9",
          topic: "test",
          minSeverity: "warn",
        },
        {
          name: "critical",
          type: "ntfy",
          server: "http://127.0.0.1:9",
          topic: "test",
          minSeverity: "emergency",
        },
      ],
      defaults: {
        oneTime: true,
        minSeverity: "alarm",
        notifiers: ["warning", "critical"],
      },
    });
    expect(getPath).not.toHaveBeenCalled();

    const path = "notifications.environment.inside.refrigerator.temperature";
    subscriber?.({
      updates: [
        {
          $source: "fixture.temperature",
          timestamp: "2026-01-01T00:00:00Z",
          values: [
            {
              path,
              value: {
                id: "temperature-alarm",
                state: "alarm",
                message: "Warm",
              },
            },
          ],
        },
      ],
    });
    await flush();
    expect(getPath).toHaveBeenCalled();
    await flush();
    expect(app.debug).toHaveBeenCalledWith(
      expect.stringContaining("Startup reconciliation complete"),
    );
    await vi.waitFor(() => {
      expect(runtime.status()).toMatchObject({
        health: {
          state: "degraded",
          reasons: [
            "warning has 1 failed notification delivery awaiting retry. Last error: NETWORK.",
          ],
        },
        reconciliation: {
          state: "complete",
          snapshotEntries: 0,
          queuedEntries: 1,
        },
        ingestion: {
          depth: 0,
          highWaterMark: 1,
          received: 1,
          processed: 1,
          rejected: 0,
        },
        scheduler: { running: false, activeRequests: 0 },
        database: { healthy: true, schemaVersion: 6, expectedSchemaVersion: 6 },
        services: [
          {
            id: "warning",
            type: "ntfy",
            pendingCount: 1,
            retryingFailureCount: 1,
            terminalFailureCount: 0,
            lastFailureCode: "NETWORK",
          },
          {
            id: "critical",
            type: "ntfy",
            pendingCount: 0,
            retryingFailureCount: 0,
            terminalFailureCount: 0,
          },
        ],
      });
    });
    expect(app.handleMessage).toHaveBeenCalledWith(
      "signalk-alert-center",
      expect.objectContaining({
        updates: [
          expect.objectContaining({
            values: [
              expect.objectContaining({
                path: "notifications.plugins.signalkAlertCenter.services.warning",
                value: expect.objectContaining({
                  state: "alert",
                  message:
                    "warning has 1 failed notification delivery awaiting retry. Last error: NETWORK.",
                }),
              }),
            ],
          }),
        ],
      }),
    );
    expect(app.setPluginStatus).toHaveBeenCalledWith(
      expect.stringContaining("degraded:"),
    );
    const repository = (
      runtime as unknown as { repository(): AlertCenterRepository }
    ).repository();
    const runtimeDatabase = (runtime as unknown as { database: AlertDatabase })
      .database;
    const fullHistoryRead = vi.spyOn(runtimeDatabase, "listAlerts");
    runtime.status();
    expect(fullHistoryRead).not.toHaveBeenCalled();
    const active = (await repository.listOccurrences({
      limit: 10,
      state: "active",
    })) as Page<{ id: string; definitionId: string }>;
    expect(fullHistoryRead).not.toHaveBeenCalled();
    expect(
      await repository.acknowledgeOccurrence(active.items[0].id),
    ).toMatchObject({ upstream: "applied" });
    expect(
      await repository.silenceOccurrence(active.items[0].id),
    ).toMatchObject({
      upstream: "applied",
    });
    expect(app.notifications.acknowledge).toHaveBeenCalledWith(
      "temperature-alarm",
    );
    expect(app.notifications.silence).toHaveBeenCalledWith("temperature-alarm");
    const updatedDefinition = (await repository.updatePolicy(
      active.items[0].definitionId,
      {
        connectivity: { mode: "wake" },
      },
    )) as { policy: { provenance: string; overriddenFields: string[] } };
    expect(updatedDefinition.policy).toMatchObject({
      provenance: "partial",
      overriddenFields: ["connectivity"],
    });
    subscriber?.({
      updates: [
        {
          $source: "fixture.temperature",
          timestamp: "2026-01-01T00:00:30Z",
          values: [
            {
              path,
              value: {
                id: "temperature-alarm",
                state: "alarm",
                message: "Still warm",
              },
            },
          ],
        },
      ],
    });
    await flush();
    expect(
      (
        runtime as unknown as { database: AlertDatabase }
      ).database.listWakeRequests(),
    ).toEqual([]);
    const definitions = (await repository.listDefinitions({
      limit: 10,
    })) as Page<{
      id: string;
      lastActivityAt?: Date;
      metadata?: { zones?: Array<{ upper?: number; state: string }> };
    }>;
    expect(
      definitions.items.find(
        (definition) => definition.id === active.items[0].definitionId,
      )?.lastActivityAt,
    ).toBeInstanceOf(Date);
    expect(
      definitions.items.find(
        (definition) => definition.id === active.items[0].definitionId,
      )?.metadata?.zones,
    ).toEqual([{ upper: 281.15, state: "alarm" }]);
    subscriber?.({
      updates: [
        {
          $source: "fixture.temperature",
          timestamp: "2026-01-01T00:01:00Z",
          values: [{ path, value: null }],
        },
      ],
    });
    await flush();
    expect(await repository.acknowledgeOccurrence(active.items[0].id)).toBe(
      "inactive",
    );
    expect(await repository.silenceOccurrence(active.items[0].id)).toBe(
      "inactive",
    );
    expect(app.notifications.acknowledge).toHaveBeenCalledTimes(1);
    expect(app.notifications.silence).toHaveBeenCalledTimes(1);
    subscriber?.({
      updates: [
        {
          $source: "fixture.temperature",
          timestamp: "2026-01-01T00:02:00Z",
          values: [{ path, value: { state: "alarm", message: "Warm again" } }],
        },
      ],
    });
    await flush();
    await runtime.stop();

    const database = new AlertDatabase(filename);
    expect(database.getDefinition(pathDefinitionId(path))).toMatchObject({
      sourceType: "zone",
      name: "Refrigerator temperature",
    });
    const occurrences = database.listOccurrences();
    expect(occurrences).toHaveLength(2);
    expect(occurrences.map((item) => item.occurrenceNumber)).toEqual([2, 1]);
    expect(occurrences.every((item) => item.oneTime)).toBe(true);
    expect(
      database.listDeliveries().map((delivery) => delivery.transportInstanceId),
    ).toEqual(["warning", "warning"]);
    expect(occurrences[0].sourceTimestamp).toEqual(
      new Date("2026-01-01T00:02:00Z"),
    );
    database.close();
  });

  it("keeps ingestion bounded and progressing while a notifier is stalled", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-pressure-"));
    directories.push(directory);
    let subscriber: ((delta: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => undefined)),
    );
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      subscriptionmanager: {
        subscribe: (
          _command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          subscriber = callback;
          unsubscribes.push(unsubscribe);
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    try {
      runtime.start({
        ingestion: { queueLimit: 10, batchSize: 2 },
        delivery: { requestTimeoutSeconds: 300 },
        notifiers: [
          {
            name: "stalled",
            type: "ntfy",
            server: "https://notify.invalid",
            topic: "test",
          },
        ],
        defaults: { notifiers: ["stalled"] },
      });
      expect(() => runtime.start({})).toThrow("already started");
      await vi.waitFor(() => {
        expect(runtime.status().reconciliation.state).toBe("complete");
      });

      subscriber?.({
        updates: [
          {
            $source: "fixture",
            values: [
              {
                path: "notifications.pressure.initial",
                value: { state: "alarm", message: "Initial" },
              },
            ],
          },
        ],
      });
      await vi.waitFor(() => {
        expect(runtime.status().scheduler.activeRequests).toBe(1);
      });

      for (let index = 0; index < 10_000; index += 1)
        subscriber?.({
          updates: [
            {
              $source: "fixture",
              values: [
                {
                  path: `notifications.pressure.${index}`,
                  value: { state: "alarm", message: String(index) },
                },
              ],
            },
          ],
        });

      expect(runtime.status().ingestion).toMatchObject({
        depth: 10,
        limit: 10,
        highWaterMark: 10,
        rejected: 9_990,
      });
      expect(app.error).toHaveBeenCalledWith(
        expect.stringContaining("ingestion queue reached"),
      );
      // Each event-loop turn must make progress independently of the stalled
      // request; draining durable writes need not finish within one second.
      let previousDepth = runtime.status().ingestion.depth;
      while (previousDepth > 0) {
        await flush();
        const { ingestion, scheduler } = runtime.status();
        expect(ingestion.depth).toBeLessThan(previousDepth);
        expect(scheduler.activeRequests).toBe(1);
        previousDepth = ingestion.depth;
      }
      expect(runtime.status().ingestion.processed).toBe(11);
    } finally {
      await runtime.stop();
      vi.unstubAllGlobals();
    }
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    const database = new AlertDatabase(join(directory, "alert-center.sqlite"));
    try {
      expect(database.listOccurrences()).toHaveLength(11);
      expect(database.pendingDeliveryCount()).toBe(11);
    } finally {
      database.close();
    }
  });

  it("stores service health notifications without delivering them", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-health-"));
    directories.push(directory);
    let subscriber: ((delta: unknown) => void) | undefined;
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      subscriptionmanager: {
        subscribe: (
          _command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          subscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      notifiers: [
        {
          name: "crew",
          type: "ntfy",
          server: "https://notify.invalid",
          topic: "test",
        },
      ],
      defaults: { notifiers: ["crew"] },
    });
    try {
      await vi.waitFor(() => {
        expect(runtime.status().reconciliation.state).toBe("complete");
      });
      subscriber?.({
        updates: [
          {
            $source: "signalk-alert-center",
            values: [
              {
                path: "notifications.plugins.signalkAlertCenter.services.crew",
                value: {
                  state: "warn",
                  method: ["visual"],
                  message: "crew has one failed delivery awaiting retry.",
                },
              },
            ],
          },
        ],
      });
      await vi.waitFor(() => {
        expect(runtime.status().alerts.active).toBe(1);
      });
      const database = (runtime as unknown as { database: AlertDatabase })
        .database;
      expect(database.listDeliveries()).toEqual([]);
      expect(
        database
          .listDefinitions()
          .find((definition) =>
            definition.pathPattern.endsWith("services.crew"),
          ),
      ).toBeDefined();
    } finally {
      await runtime.stop();
    }
  });

  it("delivers service failures and recovery only through selected other services", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-health-route-"));
    directories.push(directory);
    let subscriber: ((delta: unknown) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(undefined, { status: 204 })),
    );
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      subscriptionmanager: {
        subscribe: (
          _command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          subscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      notifiers: [
        {
          name: "primary",
          type: "ntfy",
          server: "https://notify.invalid",
          topic: "primary",
          failureNotifierIds: ["backup"],
        },
        {
          name: "backup",
          type: "ntfy",
          server: "https://notify.invalid",
          topic: "backup",
        },
      ],
    });
    try {
      await vi.waitFor(() => {
        expect(runtime.status().reconciliation.state).toBe("complete");
      });
      const publishHealth = (
        state: "warn" | "alert" | "normal",
        message: string,
      ) =>
        subscriber?.({
          updates: [
            {
              $source: "signalk-alert-center",
              values: [
                {
                  path: "notifications.plugins.signalkAlertCenter.services.primary",
                  value: { state, method: ["visual"], message },
                },
              ],
            },
          ],
        });
      publishHealth("alert", "primary delivery is awaiting retry.");
      const database = (runtime as unknown as { database: AlertDatabase })
        .database;
      await vi.waitFor(() => {
        expect(database.listDeliveries()).toMatchObject([
          {
            transportInstanceId: "backup",
            operation: "trigger",
            state: "delivered",
          },
        ]);
      });
      expect(
        database
          .listDeliveries()
          .some((delivery) => delivery.transportInstanceId === "primary"),
      ).toBe(false);

      publishHealth("warn", "primary delivery failed permanently.");
      await vi.waitFor(() => {
        expect(
          database
            .listDeliveries()
            .filter((delivery) => delivery.operation === "trigger")
            .map((delivery) => delivery.cycle)
            .sort(),
        ).toEqual([1, 2]);
      });

      publishHealth("normal", "primary delivery is operating normally.");
      await vi.waitFor(() => {
        const deliveries = database.listDeliveries();
        expect(deliveries).toHaveLength(3);
        expect(
          deliveries.every(
            (delivery) =>
              delivery.transportInstanceId === "backup" &&
              delivery.state === "delivered",
          ),
        ).toBe(true);
        expect(
          deliveries.filter((delivery) => delivery.operation === "resolve"),
        ).toHaveLength(1);
      });
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      await runtime.stop();
    }
  });

  it("completes startup while live notifications exceed the queue limit", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-startup-pressure-"));
    directories.push(directory);
    let subscriber: ((delta: unknown) => void) | undefined;
    let flooded = false;
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      getPath: vi.fn((path: string) => {
        if (path !== "vessels.self.notifications") return {};
        if (!flooded) {
          flooded = true;
          for (let index = 0; index < 10_000; index += 1)
            subscriber?.({
              updates: [
                {
                  $source: "startup-fixture",
                  values: [
                    {
                      path: `notifications.startup.${index}`,
                      value: { state: "alarm", message: String(index) },
                    },
                  ],
                },
              ],
            });
        }
        return {
          snapshot: {
            value: { state: "warn", message: "Snapshot" },
            $source: "snapshot-fixture",
          },
        };
      }),
      subscriptionmanager: {
        subscribe: (
          _command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          subscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({ ingestion: { queueLimit: 10, batchSize: 2 } });
    try {
      await vi.waitFor(
        () => {
          expect(runtime.status()).toMatchObject({
            reconciliation: {
              state: "complete",
              snapshotEntries: 1,
              queuedEntries: 10_000,
            },
            ingestion: {
              depth: 0,
              limit: 10,
              highWaterMark: 10,
              received: 10_000,
              processed: 10,
              rejected: 9_990,
            },
          });
        },
        { timeout: 10_000 },
      );
    } finally {
      await runtime.stop();
    }
  });

  it("persists Wyoming playback events separately from accepted delivery", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-wyoming-runtime-"));
    directories.push(directory);
    let notificationSubscriber: ((delta: unknown) => void) | undefined;
    let announcementListener:
      | ((event: {
          sequence: number;
          at: number;
          announcementId: string;
          state: "played";
        }) => void)
      | undefined;
    const snapshots = new Map<string, Record<string, unknown>>();
    const announcementApi = {
      version: 1 as const,
      announce: vi.fn(async (request: { requestId?: string }) => {
        const snapshot = {
          id: "sound-1",
          requestId: request.requestId,
          state: "queued" as const,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          targets: { salon: { state: "queued" as const } },
        };
        snapshots.set(snapshot.id, snapshot);
        return snapshot;
      }),
      getAnnouncement: (id: string) => snapshots.get(id),
      onAnnouncementEvent: (listener: typeof announcementListener) => {
        announcementListener = listener;
        return vi.fn();
      },
    };
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      onPropertyValues: (
        _name: string,
        callback: (history: Array<{ value: unknown }>) => void,
      ) => {
        callback([{ value: announcementApi }]);
        return vi.fn();
      },
      subscriptionmanager: {
        subscribe: (
          _command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          notificationSubscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      notifiers: [{ name: "Cabin audio", type: "wyoming" }],
      defaults: {
        minSeverity: "normal",
        notifiers: ["Cabin audio"],
        speechEnabled: false,
      },
    });
    try {
      notificationSubscriber?.({
        updates: [
          {
            $source: "fixture",
            values: [
              {
                path: "notifications.navigation.anchor",
                value: {
                  state: "alarm",
                  method: ["visual", "sound"],
                  message: "Anchor dragging",
                },
              },
            ],
          },
        ],
      });
      const repository = (
        runtime as unknown as { repository(): AlertCenterRepository }
      ).repository();
      await vi.waitFor(async () => {
        const page = (await repository.listDeliveries({ limit: 10 })) as Page<{
          state: string;
          playback: Array<{ state: string }>;
        }>;
        expect(page.items[0]).toMatchObject({
          state: "delivered",
          playback: [{ state: "queued" }],
        });
      });

      const playedAt = Date.now();
      snapshots.set("sound-1", {
        ...snapshots.get("sound-1"),
        state: "played",
        updatedAt: playedAt,
        targets: {
          salon: {
            state: "played",
            queuedAt: playedAt - 100,
            startedAt: playedAt - 50,
            finishedAt: playedAt,
          },
        },
      });
      announcementListener?.({
        sequence: 1,
        at: playedAt,
        announcementId: "sound-1",
        state: "played",
      });

      const page = (await repository.listDeliveries({ limit: 10 })) as Page<{
        state: string;
        playback: Array<{
          state: string;
          terminalAt?: Date;
          targets: Record<string, { state: string }>;
        }>;
      }>;
      expect(page.items[0]).toMatchObject({
        state: "delivered",
        playback: [
          {
            state: "played",
            terminalAt: new Date(playedAt),
            targets: { salon: { state: "played" } },
          },
        ],
      });
    } finally {
      await runtime.stop();
    }
  });

  it("waits for confirmed Internet without blocking local Wyoming delivery", async () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-offline-runtime-"));
    directories.push(directory);
    let subscriber: ((delta: unknown) => void) | undefined;
    let internetSubscriber: ((delta: unknown) => void) | undefined;
    let internetSubscription: unknown;
    let online = false;
    const fetchMock = vi.fn(async () => {
      if (!online) throw new Error("offline");
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const announcementApi = {
      version: 1 as const,
      announce: vi.fn(async (request: { requestId?: string }) => ({
        id: request.requestId ?? "announcement",
        requestId: request.requestId,
        state: "queued" as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        targets: { cabin: { state: "queued" as const } },
      })),
    };
    const app = {
      debug: vi.fn(),
      error: vi.fn(),
      getDataDirPath: () => directory,
      getPath: vi.fn(() => ({})),
      selfContext: "vessels.self",
      handleMessage: vi.fn(),
      setPluginStatus: vi.fn(),
      onPropertyValues: (
        _name: string,
        callback: (history: Array<{ value: unknown }>) => void,
      ) => {
        callback([{ value: announcementApi }]);
        return vi.fn();
      },
      subscriptionmanager: {
        subscribe: (
          command: unknown,
          unsubscribes: Array<() => void>,
          _onError: (error: unknown) => void,
          callback: (delta: unknown) => void,
        ) => {
          const paths = (
            command as { subscribe?: Array<{ path?: string }> }
          ).subscribe?.map((item) => item.path);
          if (paths?.includes("network.internet.state")) {
            internetSubscription = command;
            internetSubscriber = callback;
          } else subscriber = callback;
          unsubscribes.push(vi.fn());
        },
      },
    } as unknown as ServerAPI;
    const runtime = new AlertCenterRuntime(app);
    runtime.start({
      notifiers: [
        {
          name: "Remote ntfy",
          type: "ntfy",
          server: "https://ntfy.example",
          topic: "boat",
        },
        { name: "Cabin audio", type: "wyoming" },
      ],
      defaults: {
        minSeverity: "normal",
        notifiers: ["Remote ntfy", "Cabin audio"],
        speechEnabled: false,
      },
      connectivity: {
        enabled: false,
        internetCheckIntervalSeconds: 60,
      },
    });
    try {
      expect(internetSubscription).toMatchObject({
        context: "vessels.self",
        sourcePolicy: "preferred",
        subscribe: [{ path: "network.internet.state", policy: "instant" }],
      });
      internetSubscriber?.({
        updates: [
          {
            $source: "signalk-internet.internet",
            values: [{ path: "network.internet.state", value: "offline" }],
          },
        ],
      });
      subscriber?.({
        updates: [
          {
            $source: "fixture",
            values: [
              {
                path: "notifications.offline.test",
                value: {
                  state: "alarm",
                  method: ["sound"],
                  message: "Offline test",
                },
              },
            ],
          },
        ],
      });

      const database = (runtime as unknown as { database: AlertDatabase })
        .database;
      await vi.waitFor(() => {
        const deliveries = database.listDeliveries();
        expect(
          deliveries.find(
            (delivery) => delivery.transportInstanceId === "Remote ntfy",
          ),
        ).toMatchObject({ state: "waiting_connectivity", attemptCount: 0 });
        expect(
          deliveries.find(
            (delivery) => delivery.transportInstanceId === "Cabin audio",
          ),
        ).toMatchObject({ state: "delivered", attemptCount: 1 });
      });
      expect(announcementApi.announce).toHaveBeenCalledTimes(1);

      online = true;
      internetSubscriber?.({
        updates: [
          {
            $source: "signalk-internet.internet",
            values: [{ path: "network.internet.state", value: "online" }],
          },
        ],
      });
      await vi.waitFor(() => {
        expect(
          database
            .listDeliveries()
            .find((delivery) => delivery.transportInstanceId === "Remote ntfy"),
        ).toMatchObject({ state: "delivered", attemptCount: 1 });
      });
      expect(announcementApi.announce).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.stop();
    }
  });

  describe("legacy notifications missing after restart", () => {
    const stalePath = "notifications.pumps.vacuum.heartbeat.dataAge.dataStale";
    const livePath = "notifications.bilge.high";

    function seed(
      filename: string,
      entries: Array<{ path: string; source: string }>,
    ) {
      const before = new AlertDatabase(filename);
      const ids = entries.map(
        ({ path, source }) =>
          before.ingest(
            normalizeNotification(
              path,
              { state: "alarm", message: path },
              source,
            ),
            [],
            new Date(Date.now() - 86_400_000),
          )!.id,
      );
      before.close();
      return ids;
    }

    function start(
      notifications: Record<string, unknown>,
      startupGraceSeconds: number,
      ingestion: { queueLimit?: number; batchSize?: number } = {},
    ) {
      const directory = mkdtempSync(join(tmpdir(), "legacy-missing-"));
      directories.push(directory);
      const filename = join(directory, "alerts.sqlite");
      let subscriber: (delta: unknown) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise(() => undefined)),
      );
      const app = {
        debug: vi.fn(),
        error: vi.fn(),
        getDataDirPath: () => directory,
        getPath: vi.fn(() => notifications),
        selfContext: "vessels.self",
        handleMessage: vi.fn(),
        setPluginStatus: vi.fn(),
        subscriptionmanager: {
          subscribe: (
            command: { subscribe: Array<{ path: string }> },
            unsubscribes: Array<() => void>,
            _onError: unknown,
            callback: (delta: unknown) => void,
          ) => {
            if (
              command.subscribe.some(({ path }) => path === "notifications.*")
            )
              subscriber = callback;
            unsubscribes.push(vi.fn());
          },
        },
      } as unknown as ServerAPI;
      const runtime = new AlertCenterRuntime(app);
      return {
        filename,
        app,
        runtime,
        publish: (path: string, source: string) =>
          subscriber({
            updates: [
              {
                $source: source,
                values: [{ path, value: { state: "alarm", message: path } }],
              },
            ],
          }),
        run: () =>
          runtime.start({
            storage: { path: filename },
            ingestion: { ...ingestion, startupGraceSeconds },
            notifiers: [
              {
                name: "crew",
                type: "ntfy",
                server: "https://notify.invalid",
                topic: "boat",
              },
            ],
            defaults: { notifiers: ["crew"] },
          }),
        database: () =>
          (runtime as unknown as { database: AlertDatabase }).database,
      };
    }

    const graceEnded = (app: ServerAPI) =>
      vi.waitFor(
        () =>
          expect(app.debug).toHaveBeenCalledWith(
            expect.stringContaining("Startup grace period ended"),
          ),
        { timeout: 3000 },
      );

    it("closes notifications not republished within the grace period", async () => {
      const context = start(
        {
          bilge: {
            high: {
              value: { state: "alarm", message: livePath },
              $source: "bilge",
            },
          },
        },
        1,
      );
      const [stale, live] = seed(context.filename, [
        { path: stalePath, source: "watchdog" },
        { path: livePath, source: "bilge" },
      ]);
      context.run();
      try {
        await vi.waitFor(() =>
          expect(context.runtime.status().reconciliation.state).toBe(
            "complete",
          ),
        );
        expect(context.database().getAlert(stale).currentState).toBe("active");

        await graceEnded(context.app);
        const database = context.database();
        expect(database.getAlert(stale)).toMatchObject({
          currentState: "cleared",
          currentSeverity: "normal",
        });
        expect(
          database
            .listAlertEvents(stale)
            .some((event) => event.eventType === "missing_on_startup"),
        ).toBe(true);
        expect(database.getAlert(live).currentState).toBe("active");
        expect(database.listOccurrences()).toHaveLength(2);
        expect(database.listDeliveries()).toEqual([]);
      } finally {
        await context.runtime.stop();
      }
    });

    it("continues an alarm republished during the grace period without notifying again", async () => {
      const context = start({}, 1);
      const [stale] = seed(context.filename, [
        { path: stalePath, source: "watchdog" },
      ]);
      context.run();
      try {
        await vi.waitFor(() =>
          expect(context.runtime.status().reconciliation.state).toBe(
            "complete",
          ),
        );
        context.publish(stalePath, "watchdog");

        await graceEnded(context.app);
        const database = context.database();
        expect(database.listOccurrences()).toMatchObject([
          { id: stale, currentState: "active", occurrenceNumber: 1 },
        ]);
        expect(database.listDeliveries()).toEqual([]);
      } finally {
        await context.runtime.stop();
      }
    });

    it("treats other sources as present only while their own value is active", async () => {
      const context = start(
        {
          bilge: {
            high: {
              value: { state: "alarm", message: livePath },
              $source: "primary",
              values: {
                primary: { value: { state: "alarm", message: livePath } },
                secondary: { value: { state: "alarm", message: livePath } },
                recovered: { value: { state: "normal", message: livePath } },
              },
            },
          },
        },
        0,
      );
      const [primary, secondary, recovered] = seed(context.filename, [
        { path: livePath, source: "primary" },
        { path: livePath, source: "secondary" },
        { path: livePath, source: "recovered" },
      ]);
      context.run();
      try {
        await graceEnded(context.app);
        const database = context.database();
        expect(database.getAlert(primary).currentState).toBe("active");
        expect(database.getAlert(secondary).currentState).toBe("active");
        expect(database.getAlert(recovered).currentState).toBe("cleared");
      } finally {
        await context.runtime.stop();
      }
    });

    it("recovers a missing secondary fridge notification at startup and after a rejected update", async () => {
      const source = "self.notificationhandler";
      const path = "notifications.environment.refrigerator.temperature";
      const value = { state: "warn", message: "Fridge above 6 °C" };
      const values: Record<string, unknown> = { [source]: { value } };
      const model = {
        environment: {
          refrigerator: {
            temperature: {
              value: { state: "normal" },
              $source: "other",
              values,
            },
          },
        },
      };
      const context = start(model, 0, { queueLimit: 10, batchSize: 1 });
      context.run();
      try {
        await graceEnded(context.app);
        const db = context.database();
        const fridge = () =>
          db.listOccurrences().filter((row) => row.path === path);
        expect(fridge()).toHaveLength(1);
        const original = fridge()[0].id;
        const initial = db
          .listDeliveries()
          .filter((row) => row.alertId === original);
        expect(initial).toHaveLength(1);
        for (let pass = 0; pass < 3; pass++) {
          for (let i = 0; i < 12; i++)
            context.publish(`notifications.burst.${i}`, "burst");
          values[source] = { value: pass === 0 ? null : value };
          context.publish(path, source);
          await vi.waitFor(() =>
            expect(
              fridge().filter((row) => row.currentState === "active"),
            ).toHaveLength(pass === 0 ? 0 : 1),
          );
          await vi.waitFor(() =>
            expect(context.runtime.status().ingestion.depth).toBe(0),
          );
        }
        expect(fridge()).toHaveLength(2);
        expect(db.getAlert(original).currentState).toBe("cleared");
        const current = fridge().find((row) => row.currentState === "active")!;
        expect(
          db.listDeliveries().filter((row) => row.alertId === current.id),
        ).toHaveLength(1);
      } finally {
        await context.runtime.stop();
      }
    });

    it("records a live notification missing from storage when the dashboard reconnects", async () => {
      const model: Record<string, unknown> = {};
      const context = start(model, 0);
      context.run();
      try {
        await graceEnded(context.app);
        model.environment = {
          refrigerator: {
            temperature: {
              $source: "self.notificationhandler",
              value: { state: "warn", message: "Warm fridge" },
            },
          },
        };
        const connect = () =>
          (
            context.runtime as unknown as {
              subscribeChanges(listener: () => void): () => void;
            }
          ).subscribeChanges(() => {});
        const close = connect();
        await vi.waitFor(() =>
          expect(context.database().listOccurrences()).toHaveLength(1),
        );
        close();
        const disconnect = connect();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(context.database().listOccurrences()).toHaveLength(1);
        expect(context.database().listDeliveries()).toHaveLength(1);
        disconnect();
      } finally {
        await context.runtime.stop();
      }
    });

    it("counts a republish the full ingestion queue rejected as present", async () => {
      const context = start({}, 1, { queueLimit: 10, batchSize: 1 });
      const [stale] = seed(context.filename, [
        { path: stalePath, source: "watchdog" },
      ]);
      context.run();
      try {
        await vi.waitFor(() =>
          expect(context.runtime.status().reconciliation.state).toBe(
            "complete",
          ),
        );
        for (let index = 0; index < 12; index += 1)
          context.publish(`notifications.burst.${index}`, "burst");
        context.publish(stalePath, "watchdog");
        expect(context.runtime.status().ingestion.rejected).toBeGreaterThan(0);

        await graceEnded(context.app);
        expect(context.database().getAlert(stale).currentState).toBe("active");
      } finally {
        await context.runtime.stop();
      }
    });

    it("cancels the sweep when stopped before the grace period ends", async () => {
      const context = start({}, 1);
      const [stale] = seed(context.filename, [
        { path: stalePath, source: "watchdog" },
      ]);
      context.run();
      await vi.waitFor(() =>
        expect(context.runtime.status().reconciliation.state).toBe("complete"),
      );
      await context.runtime.stop();
      await new Promise((resolve) => setTimeout(resolve, 1200));

      expect(context.app.debug).not.toHaveBeenCalledWith(
        expect.stringContaining("Startup grace period ended"),
      );
      const database = new AlertDatabase(context.filename);
      try {
        expect(database.getAlert(stale).currentState).toBe("active");
      } finally {
        database.close();
      }
    });
  });
});
