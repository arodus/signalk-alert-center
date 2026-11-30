import { ruleDefinition } from "./signalk/alert-rules";
import {
  CoreAlert,
  coreAlertsApi,
  coreAlertEntry,
  coreConditionActive,
  coreNeedsAttention,
  extractCoreAlertEntries,
  isSelfAlert,
  normalizeCoreAlert,
  isCoreAlert,
} from "./signalk/core-alerts";
import { mayWritePath } from "./signalk/permissions";
import { QuietHoursClock } from "./suppression/quiet-hours";
import { SuppressionStore, SuppressionReason } from "./suppression/store";
import { publishSnooze, registerSnoozePuts } from "./signalk/snooze";
import { registerControlMetadata } from "./signalk/control-metadata";
import {
  publishQuietHoursControl,
  registerQuietHoursPut,
} from "./signalk/quiet-hours";
import path from "node:path";
import {
  Context,
  NotificationId,
  Path,
  PluginRouter,
  ServerAPI,
} from "@signalk/server-api";
import { AlertLifecycle } from "./alerts/lifecycle";
import {
  normalizeNotification,
  normalizeSeverity,
  notificationSourceKey,
} from "./alerts/normalize";
import { AlertPolicyResolver, EffectivePolicy } from "./alerts/policy";
import {
  AlertDefinitionRecord,
  AlertPolicyField,
  AlertRecord,
  DeliveryRecord,
  Severity,
  severityRank,
} from "./alerts/types";
import { listConfiguredZones } from "./alerts/zones";
import {
  ActionResult,
  AlertCenterChange,
  AlertCenterRepository,
  AlertPolicyPatch,
  DefinitionQuery,
  EventQuery,
  OccurrenceQuery,
  OccurrenceWriteAuthorization,
  RouterLike,
  registerAlertCenterRoutes,
  registerRoutes,
} from "./api/routes";
import { NotifierConfig, PluginConfig, validateConfig } from "./config";
import {
  InternetAvailabilityMonitor,
  InternetAvailabilityStatus,
} from "./connectivity/availability";
import {
  ConnectivityManager,
  ConnectivitySessionSnapshot,
  ConnectivityState,
} from "./connectivity/manager";
import { createSignalKSwitch } from "./connectivity/signalk-switch";
import { DeliveryScheduler } from "./delivery/scheduler";
import { ServerDisplayUnits } from "./signalk/display-units";
import {
  extractInternetState,
  INTERNET_STATE_PATH,
  internetStateSnapshot,
} from "./signalk/internet-state";
import {
  extractNavigationState,
  isAnchoredOrMoored,
  NavigationStateObservation,
  navigationStateSnapshot,
} from "./signalk/navigation-state";
import { captureMessageSample } from "./signalk/message-sample";
import {
  extractNotificationEntries,
  iterateSnapshotNotificationEntries,
  serverManagesNotifications,
  SignalKNotificationInput,
} from "./signalk/notifications";
import { BoundedIngestionQueue } from "./signalk/ingestion-queue";
import { ignoredPathMatcher } from "./signalk/ignored-paths";
import {
  isServiceHealthPath,
  serviceHealthMessage,
  serviceHealthPath,
  serviceHealthState,
} from "./signalk/service-health";
import { AlertDatabase } from "./storage/db";
import { DiscordTransport } from "./transports/discord";
import { NtfyTransport } from "./transports/ntfy";
import { PagerDutyTransport } from "./transports/pagerduty";
import { TelegramTransport } from "./transports/telegram";
import { PushoverTransport } from "./transports/pushover";
import { NotificationTransport } from "./transports/transport";
import {
  WyomingAnnouncementApi,
  WyomingAnnouncementContent,
  WyomingAnnouncementSnapshot,
  WyomingTransport,
} from "./transports/wyoming";
import {
  NotificationTestOperation,
  NotificationTestResult,
  testNotificationService,
} from "./transports/test-service";

const MAX_TIMER_DELAY = 2_147_000_000;
const UPSTREAM_ACTION_TIMEOUT_MS = 5_000;
const DEFAULT_INGESTION_QUEUE_LIMIT = 2_000;
const DEFAULT_INGESTION_BATCH_SIZE = 100;
const DEFAULT_STARTUP_GRACE_SECONDS = 120;
const MISSING_SWEEP_LOG_LIMIT = 20;
const QUEUE_WARNING_INTERVAL_MS = 60_000;
const connectivityStates: ConnectivityState[] = [
  "OFF",
  "REQUESTING_ON",
  "POWERED",
  "WAITING_FOR_INTERNET",
  "ONLINE",
  "IDLE_COOLDOWN",
  "REQUESTING_OFF",
  "FAULT",
];

interface PropertyValueEntry {
  value?: unknown;
}

interface PropertyValueApp {
  onPropertyValues?(
    name: string,
    callback: (history: PropertyValueEntry[]) => void,
  ): (() => void) | void;
}

interface DefinitionView extends AlertDefinitionRecord {
  reportedNormal?: boolean;
  reportedClear?: boolean;
  description?: string;
  zone?: string;
  oneTime: boolean;
  fireCount: number;
  lastFiredAt?: Date;
  lastActivityAt?: Date;
  policy: EffectivePolicy;
}

export class AlertCenterRuntime {
  // Live normal reports are rebuilt from the server snapshot on each start.
  private legacySnapshotNeeded = false;
  private checkMissingNotifications = false;
  private readonly clearedDefinitions = new Set<string>();
  private readonly normalSources = new Map<string, Set<string | undefined>>();
  private database?: AlertDatabase;
  private scheduler?: DeliveryScheduler;
  private connectivity?: ConnectivityManager;
  private internet?: InternetAvailabilityMonitor;
  private policy?: AlertPolicyResolver;
  private unsubscribe?: () => void;
  private coreStartupSnapshot?: CoreAlert[];
  private activationTimer?: ReturnType<typeof setTimeout>;
  private deliveryTimer?: ReturnType<typeof setTimeout>;
  private zoneRefreshTimer?: ReturnType<typeof setInterval>;
  private zoneMetadataTimer?: ReturnType<typeof setTimeout>;
  private retentionTimer?: ReturnType<typeof setInterval>;
  private reconcilingStartup = false;
  private ingestionQueue = new BoundedIngestionQueue(
    DEFAULT_INGESTION_QUEUE_LIMIT,
  );
  private ingestionImmediate?: ReturnType<typeof setImmediate>;
  private isIgnoredPath = ignoredPathMatcher();
  private startupImmediate?: ReturnType<typeof setImmediate>;
  private deliveryImmediate?: ReturnType<typeof setImmediate>;
  private deliveryRun?: Promise<void>;
  private deliveryRerunRequested = false;
  private runtimeGeneration = 0;
  private stopping = false;
  private suppression?: SuppressionStore;
  private suppressionTimer?: ReturnType<typeof setTimeout>;
  private startupGraceTimer?: ReturnType<typeof setTimeout>;
  /** Legacy source keys observed since start, until the startup grace ends. */
  private startupSeenSourceKeys?: Set<string>;
  private navigationState?: NavigationStateObservation;
  private lastSnoozeEffectiveness?: string;
  private readonly manualAnnouncements = new Map<string, string>();
  private readonly quietHoursClock = new QuietHoursClock();
  private startCount = 0;
  private stopCount = 0;
  private lastQueueWarningAt = 0;
  private config: PluginConfig = {};
  private transports = new Map<string, NotificationTransport>();
  private notifierTests = new Set<string>();
  private serviceHealthFingerprints = new Map<string, string>();
  private wyomingApi?: WyomingAnnouncementApi;
  private wyomingUnsubscribe?: () => void;
  private wyomingAnnouncementUnsubscribe?: () => void;
  private changeRevision = 0;
  private changeListeners = new Set<(change: AlertCenterChange) => void>();
  private retentionState?: {
    lastRunAt: Date;
    cutoff: Date;
    eligibleOccurrences: number;
    deletedOccurrences: number;
    remainingEligibleOccurrences: number;
  };
  private reconciliationState: {
    state: "idle" | "running" | "complete" | "failed";
    startedAt?: Date;
    completedAt?: Date;
    durationMs?: number;
    snapshotEntries?: number;
    queuedEntries?: number;
    error?: string;
  } = { state: "idle" };

  constructor(private readonly app: ServerAPI) {}

  private db(): AlertDatabase {
    if (!this.database) throw new Error("Plugin is not started");
    return this.database;
  }

  private policies(): AlertPolicyResolver {
    if (!this.policy) throw new Error("Plugin is not started");
    return this.policy;
  }

  private databasePath(options: PluginConfig): string {
    const configuredPath =
      options.storage?.path?.trim() || "alert-center.sqlite";
    return path.isAbsolute(configuredPath)
      ? configuredPath
      : path.join(this.app.getDataDirPath(), configuredPath);
  }

  resetDatabase(options: PluginConfig): void {
    validateConfig(options);
    const database = new AlertDatabase(this.databasePath(options));
    try {
      database.reset();
    } finally {
      database.close();
    }
  }

  summary() {
    return {
      alerts: {
        pendingDelivery: this.database?.pendingDeliveryCount() ?? 0,
        undeliveredDelivery: this.database?.undeliveredDeliveryCount() ?? 0,
      },
      snooze: this.snoozeStatus(),
      quietHours: this.suppression?.getQuietHoursControl() ?? { enabled: true },
      connectivity: {
        state: this.connectivity?.state ?? "OFF",
        internetAvailability: this.internet?.status() ?? { state: "unknown" },
      },
    };
  }

  status() {
    const alertStats = this.database?.alertStats();
    const database = this.database?.operationalStatus();
    const ingestion = this.ingestionQueue.stats();
    const scheduler = this.scheduler?.status() ?? {
      running: false,
      activeRequests: 0,
      lastError: undefined,
    };
    const services = (this.config.notifiers ?? []).map((notifier) => {
      const service = database?.services.find(
        (item) => item.id === notifier.name,
      );
      return {
        id: notifier.name,
        name: notifier.name,
        type: notifier.type,
        enabled: notifier.enabled !== false,
        requiresInternet: notifier.type !== "wyoming",
        quietHours: this.effectiveQuietWindow(notifier),
        pendingCount: service?.pendingCount ?? 0,
        retryingFailureCount: service?.retryingFailureCount ?? 0,
        terminalFailureCount: service?.terminalFailureCount ?? 0,
        lastSuccessAt: service?.lastSuccessAt,
        lastFailureAt: service?.lastFailureAt,
        lastFailureCode: service?.lastFailureCode,
      };
    });
    const faultReasons = [
      database && !database.healthy
        ? (database.error ?? "Database schema is not healthy")
        : undefined,
      this.connectivity?.state === "FAULT"
        ? (this.connectivity.lastError ?? "Connectivity is in a fault state")
        : undefined,
      this.reconciliationState.state === "failed"
        ? (this.reconciliationState.error ?? "Startup reconciliation failed")
        : undefined,
    ].filter((reason): reason is string => Boolean(reason));
    const degradedReasons = [
      this.reconciliationState.state === "running"
        ? "Startup reconciliation is still running"
        : undefined,
      scheduler.lastError
        ? `Delivery scheduler failed: ${scheduler.lastError}`
        : undefined,
      ingestion.rejected > 0
        ? `${ingestion.rejected} notification update(s) rejected at the ingestion queue limit`
        : undefined,
      database?.overdueActivationCount
        ? `${database.overdueActivationCount} activation(s) overdue`
        : undefined,
      this.config.connectivity?.enabled && this.internet?.state === "unknown"
        ? `Automatic connection control is blocked until @meri-imperiumi/signalk-internet publishes a valid Internet state`
        : undefined,
      ...services
        .filter(
          (service) =>
            service.enabled &&
            (service.retryingFailureCount > 0 ||
              service.terminalFailureCount > 0),
        )
        .map((service) => serviceHealthMessage(service)),
    ].filter((reason): reason is string => Boolean(reason));
    const health = faultReasons.length
      ? { state: "fault" as const, reasons: faultReasons }
      : degradedReasons.length
        ? { state: "degraded" as const, reasons: degradedReasons }
        : { state: "healthy" as const, reasons: [] as string[] };
    const snooze = this.snoozeStatus();
    return {
      alertSources: coreAlertsApi(this.app)
        ? ["notifications", "alerts"]
        : ["notifications"],
      health,
      snooze,
      quietHours: this.suppression?.getQuietHoursControl() ?? {
        enabled: true,
      },
      suppressionEvents: this.suppression?.events() ?? [],
      runtime: {
        generation: this.runtimeGeneration,
        startCount: this.startCount,
        stopCount: this.stopCount,
        changeListeners: this.changeListeners.size,
      },
      reconciliation: this.reconciliationState,
      scheduler,
      ingestion: {
        ...ingestion,
        batchSize:
          this.config.ingestion?.batchSize ?? DEFAULT_INGESTION_BATCH_SIZE,
        reconcilingStartup: this.reconcilingStartup,
        workerScheduled: Boolean(this.ingestionImmediate),
      },
      connectivity: this.connectivity
        ? {
            state: this.connectivity.state,
            switchOn: this.connectivity.switchOn,
            ownedByPlugin: this.connectivity.ownedByPlugin,
            lastError: this.connectivity.lastError,
            lastTransitionAt: this.connectivity.lastTransitionAt,
            lastTransitionFrom: this.connectivity.lastTransitionFrom,
            lastInternetCheckAt: this.connectivity.lastInternetCheckAt,
            lastInternetAvailable: this.connectivity.lastInternetAvailable,
            lastInternetCheckError: this.connectivity.lastInternetCheckError,
            pendingWakeCount: database?.pendingWakeCount ?? 0,
            nextWakeAt:
              database?.nextWakeAt ?? this.connectivity.scheduledWakeAt,
            shutdownDeferredReason:
              this.connectivity.lastShutdownDeferredReason,
            internetAvailability: this.internet?.status() ?? {
              state: "unknown",
            },
          }
        : {
            state: "OFF",
            switchOn: undefined,
            ownedByPlugin: false,
            pendingWakeCount: database?.pendingWakeCount ?? 0,
            nextWakeAt: database?.nextWakeAt,
            internetAvailability: this.internet?.status() ?? {
              state: "unknown",
            },
          },
      alerts: {
        definitions: this.database ? this.visibleDefinitions().length : 0,
        total: alertStats?.total ?? 0,
        active: alertStats?.active ?? 0,
        pendingActivation: alertStats?.pendingActivation ?? 0,
        pendingDelivery: this.database?.pendingDeliveryCount() ?? 0,
      },
      database,
      schemaVersion: database?.schemaVersion,
      services,
      retention: {
        enabled: this.config.retention?.enabled ?? false,
        maxAgeDays: this.config.retention?.maxAgeDays ?? 365,
        batchSize: this.config.retention?.batchSize ?? 100,
        intervalHours: this.config.retention?.intervalHours ?? 24,
        ...this.retentionState,
      },
    };
  }

  statusMessage(): string {
    const current = this.status();
    return `${current.health.state}: ${current.alerts.active} active, ${current.alerts.pendingDelivery} deliveries pending`;
  }

  private debug(message: string): void {
    this.app.debug(`[alert-center] ${message}`);
  }

  private reportAsyncError(context: string, error: unknown): void {
    this.app.error(
      `[alert-center] ${context}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    if (this.database) this.app.setPluginStatus(this.statusMessage());
  }

  private publishServiceHealthNotifications(): void {
    if (!this.database || this.stopping) return;
    const services = this.status().services.filter(
      (service) => service.enabled,
    );
    for (const service of services) {
      const state = serviceHealthState(service);
      const message = serviceHealthMessage(service);
      const value = {
        state,
        method: ["visual"],
        message,
        data: {
          serviceId: service.id,
          serviceType: service.type,
          retryingFailureCount: service.retryingFailureCount,
          terminalFailureCount: service.terminalFailureCount,
          ...(state !== "normal" && service.lastFailureCode
            ? { lastFailureCode: service.lastFailureCode }
            : {}),
        },
      };
      const fingerprint = JSON.stringify(value);
      if (this.serviceHealthFingerprints.get(service.id) === fingerprint)
        continue;
      this.serviceHealthFingerprints.set(service.id, fingerprint);
      this.app.handleMessage("signalk-alert-center", {
        context: this.app.selfContext as Context,
        updates: [
          {
            values: [{ path: serviceHealthPath(service.id) as Path, value }],
          },
        ],
      });
      this.debug(
        `Published service health: service=${service.id}, state=${state}, retryingFailures=${service.retryingFailureCount}, terminalFailures=${service.terminalFailureCount}`,
      );
    }
  }

  private clearServiceHealthNotifications(): void {
    for (const service of (this.config.notifiers ?? []).filter(
      (candidate) => candidate.enabled !== false,
    ))
      this.app.handleMessage("signalk-alert-center", {
        context: this.app.selfContext as Context,
        updates: [
          {
            values: [
              { path: serviceHealthPath(service.name) as Path, value: null },
            ],
          },
        ],
      });
  }

  private emitChange(reason: string): void {
    const change = {
      revision: ++this.changeRevision,
      reason,
      occurredAt: new Date().toISOString(),
    };
    for (const listener of this.changeListeners) {
      try {
        listener(change);
      } catch (error) {
        this.changeListeners.delete(listener);
        this.app.error(
          `[alert-center] Removed failed dashboard event listener: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.publishServiceHealthNotifications();
    this.app.setPluginStatus(this.statusMessage());
  }

  private subscribeChanges(
    listener: (change: AlertCenterChange) => void,
  ): () => void {
    this.changeListeners.add(listener);
    this.checkMissingNotifications = true;
    if (!this.reconcilingStartup) this.scheduleIngestionDrain();
    listener({
      revision: this.changeRevision,
      reason: "connected",
      occurredAt: new Date().toISOString(),
    });
    return () => this.changeListeners.delete(listener);
  }

  private suppressionReason(
    delivery?: DeliveryRecord,
    manualService?: string,
  ): SuppressionReason | undefined {
    const snooze = this.snoozeStatus();
    // Expiry is reconciled before removing the guard, including at startup.
    if (snooze?.effective)
      return {
        reason: "snooze",
        startedAt: snooze.startedAt!,
        endsAt: snooze.endsAt!,
      };
    if (delivery) {
      const alert = this.database?.getAlert(delivery.alertId);
      if (
        alert?.coreAlert &&
        this.config.notifiers?.some(
          (service) =>
            service.name === delivery.transportInstanceId &&
            service.type === "wyoming",
        ) &&
        ((delivery.operation === "resolve" && !alert.coreResolutionConfirmed) ||
          alert.coreAlert.silenced ||
          (delivery.operation !== "resolve" &&
            !coreNeedsAttention(alert.coreAlert)))
      ) {
        return {
          reason:
            (delivery.operation === "resolve" &&
              !alert.coreResolutionConfirmed) ||
            alert.coreAlert.state === "acknowledged" ||
            alert.coreAlert.state === "normal"
              ? "core_inactive"
              : "core_silence",
          startedAt: alert.coreAlert.stateChangedAt,
          endsAt: alert.coreAlert.silencedUntil ?? "9999-12-31T23:59:59.999Z",
        };
      }
      return this.serviceQuietReason(
        delivery.transportInstanceId,
        alert?.currentState === "active"
          ? alert.currentSeverity
          : (delivery.alertSnapshot?.severity ??
              alert?.currentSeverity ??
              "normal"),
        delivery.operation,
      );
    }
    return manualService
      ? this.serviceQuietReason(manualService, "normal", "notify")
      : undefined;
  }

  private serviceQuietReason(
    serviceId: string,
    severity: Severity,
    operation: DeliveryRecord["operation"],
  ): SuppressionReason | undefined {
    const service = this.config.notifiers?.find(
      (item) => item.name === serviceId,
    );
    if (!service || service.enabled === false) return undefined;
    // Keep already-open PagerDuty incidents in sync during quiet hours.
    if (
      service.type === "pagerduty" &&
      (operation === "resolve" || operation === "acknowledge")
    )
      return undefined;
    if (this.suppression?.getQuietHoursControl().enabled === false)
      return undefined;
    const window = this.quietHoursClock.window(serviceId, service.quietHours);
    if (
      window.active &&
      severityRank(severity) < severityRank(window.minimumSeverity!)
    )
      return {
        reason: "quiet_hours",
        startedAt: window.startedAt!,
        endsAt: window.endsAt!,
      };
    return undefined;
  }

  private snoozeStatus() {
    const snooze = this.suppression?.getSnooze();
    if (!snooze) return undefined;
    const guardEnabled = this.config.snooze?.onlyWhenAnchoredOrMoored === true;
    const permitted = !guardEnabled || isAnchoredOrMoored(this.navigationState);
    const bypassReason = !guardEnabled
      ? undefined
      : this.navigationState?.value
        ? "navigation_state_not_anchored_or_moored"
        : "navigation_state_unavailable";
    return {
      ...snooze,
      effective: snooze.active && permitted,
      bypassed: snooze.active && !permitted,
      guardEnabled,
      ...(snooze.active && !permitted ? { bypassReason } : {}),
      ...(guardEnabled
        ? {
            navigationState: this.navigationState ?? {
              value: null,
            },
          }
        : {}),
    };
  }

  private recordSnoozeEffectiveness(): void {
    const snooze = this.snoozeStatus();
    if (!snooze?.active || !snooze.guardEnabled) {
      this.lastSnoozeEffectiveness = undefined;
      return;
    }
    const fingerprint = JSON.stringify({
      effective: snooze.effective,
      state: snooze.navigationState?.value,
      reason: snooze.bypassReason,
    });
    if (fingerprint === this.lastSnoozeEffectiveness) return;
    this.lastSnoozeEffectiveness = fingerprint;
    this.suppression?.audit("snooze_effectiveness_changed", {
      effective: snooze.effective,
      navigationState: snooze.navigationState,
      reason: snooze.bypassReason,
    });
  }

  private updateNavigationState(observation: NavigationStateObservation): void {
    const previous = this.navigationState;
    this.navigationState = observation;
    if (previous?.value === observation.value) return;
    this.debug(
      `Navigation state changed: ${previous?.value ?? "unavailable"} -> ${observation.value ?? "unavailable"}`,
    );
    this.reconcileSuppression();
    this.scheduleNextWake();
    this.requestDeliveryRun();
    this.emitChange("snooze");
  }

  private effectiveQuietWindow(
    service: Pick<NotifierConfig, "name" | "quietHours">,
  ) {
    const window = this.quietHoursClock.window(
      service.name,
      service.quietHours,
    );
    if (
      !window.enabled ||
      this.suppression?.getQuietHoursControl().enabled !== false
    )
      return window;
    return {
      ...window,
      active: false,
      suspended: true,
      startedAt: undefined,
      endsAt: undefined,
    };
  }

  private canWakeForAlert(id: string): boolean {
    if (this.reconcilingStartup || this.suppressionReason() || !this.database)
      return false;
    const alert = this.database.getAlert(id);
    if (
      alert.currentState !== "active" ||
      (alert.coreAlert && !coreConditionActive(alert.coreAlert))
    )
      return false;
    const targets = this.database.db
      .prepare(
        "SELECT transport_instance_id, minimum_severity FROM occurrence_notifier_thresholds WHERE alert_id=?",
      )
      .all(id);
    return targets.some((target) => {
      const service = this.config.notifiers?.find(
        (item) => item.name === target.transport_instance_id,
      );
      return (
        service &&
        service.enabled !== false &&
        service.type !== "wyoming" &&
        severityRank(alert.currentSeverity) >=
          severityRank(target.minimum_severity as Severity) &&
        !this.serviceQuietReason(service.name, alert.currentSeverity, "notify")
      );
    });
  }

  private hasInternetStateProvider(): boolean {
    return Boolean(this.internet && this.internet.state !== "unknown");
  }

  private hasEligibleConnectivityWork(): boolean {
    if (!this.suppression || this.suppressionReason()) return false;
    return this.suppression
      .pending()
      .some(
        (delivery) =>
          !this.suppressionReason(delivery) &&
          this.config.notifiers?.some(
            (service) =>
              service.name === delivery.transportInstanceId &&
              service.enabled !== false &&
              service.type !== "wyoming",
          ),
      );
  }

  private maySend(delivery: DeliveryRecord): boolean {
    const reason = this.suppressionReason(delivery);
    if (!reason) return this.gateOfflineDelivery(delivery);
    this.suppression?.hold(
      this.db().getDelivery(delivery.id) ?? delivery,
      reason,
    );
    return false;
  }

  private transportRequiresInternet(delivery: DeliveryRecord): boolean {
    return (
      this.transports.get(delivery.transportInstanceId)?.requiresInternet ===
      true
    );
  }

  private gateOfflineDelivery(delivery: DeliveryRecord): boolean {
    if (
      !this.transportRequiresInternet(delivery) ||
      this.internet?.available !== false
    )
      return true;
    if (this.db().waitForConnectivity(delivery.id))
      this.debug(
        `Waiting for Internet: deliveryId=${delivery.id}, service=${delivery.transportInstanceId}`,
      );
    return false;
  }

  private onInternetAvailability(status: InternetAvailabilityStatus): void {
    if (!this.database || this.stopping) return;
    // A durable wake request may have been held while the optional provider was
    // unavailable. Reconsider it on every state transition, and cancel an
    // already-scheduled timer if the provider clears its value.
    this.scheduleNextWake();
    if (status.available === false) {
      let waiting = 0;
      for (const delivery of this.suppression?.pending() ?? []) {
        if (
          this.transportRequiresInternet(delivery) &&
          this.db().waitForConnectivity(delivery.id)
        )
          waiting += 1;
      }
      if (waiting) {
        this.debug(`Internet ${status.state}: ${waiting} delivery(s) waiting`);
        this.scheduleNextDelivery();
      }
      this.emitChange(`internet_${status.state}`);
      return;
    }
    const resumed = this.db().resumeWaitingForConnectivity();
    if (resumed)
      this.debug(
        status.available
          ? `Internet ${status.state}: resumed ${resumed} delivery(s)`
          : `Internet state unavailable: returned ${resumed} delivery(s) to the normal retry schedule`,
      );
    this.scheduleNextDelivery();
    this.requestDeliveryRun();
    this.emitChange(`internet_${status.state}`);
  }

  private cancelAnnouncement(
    snapshot: WyomingAnnouncementSnapshot,
    deliveryId?: string,
    manualService?: string,
  ): void {
    const delivery = deliveryId
      ? this.database?.getDelivery(deliveryId)
      : undefined;
    const reason = this.suppressionReason(delivery, manualService);
    if (!reason || !["queued", "playing", "partial"].includes(snapshot.state))
      return;
    try {
      if (!this.wyomingApi?.cancelAnnouncement)
        throw new Error(
          "Installed Wyoming cannot cancel queued or playing audio; new announcements are blocked.",
        );
      const result = this.wyomingApi.cancelAnnouncement(snapshot.id);
      if (result && delivery && reason.reason !== "core_inactive")
        this.suppression?.hold(delivery, reason, new Date(), true);
      if (!result || ["queued", "playing"].includes(result.state))
        throw new Error("Wyoming has not confirmed audio cancellation.");
      if (delivery) {
        if (reason.reason !== "core_inactive")
          this.suppression?.hold(delivery, reason, new Date(), true);
        const playback = this.database?.getWyomingPlayback(snapshot.id);
        if (playback)
          this.recordWyomingAnnouncement(delivery.id, playback.kind, result);
      }
    } catch (error) {
      this.suppression?.setCleanupError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private reconcileSuppression(): void {
    if (!this.database || !this.suppression) return;
    this.recordSnoozeEffectiveness();
    for (const delivery of this.suppression.pending()) {
      if (this.suppressionReason(delivery)?.reason === "core_inactive")
        this.database.suppressCoreAudio(delivery.id);
    }
    this.suppression.reconcile(
      (delivery) => this.suppressionReason(delivery),
      new Date(),
      (delivery) =>
        this.config.notifiers?.some(
          (service) =>
            service.name === delivery.transportInstanceId &&
            service.type === "pagerduty",
        ) ?? false,
    );
    for (const playback of this.database.listIncompleteWyomingPlaybacks()) {
      const snapshot = this.wyomingApi?.getAnnouncement?.(
        playback.announcementId,
      );
      if (snapshot) this.cancelAnnouncement(snapshot, playback.deliveryId);
    }
    for (const [id, service] of this.manualAnnouncements) {
      const snapshot = this.wyomingApi?.getAnnouncement?.(id);
      if (snapshot) this.cancelAnnouncement(snapshot, undefined, service);
      if (!snapshot || !["queued", "playing"].includes(snapshot.state))
        this.manualAnnouncements.delete(id);
    }
    if (this.suppressionTimer) clearTimeout(this.suppressionTimer);
    const snooze = this.suppression.getSnooze();
    const boundaries: number[] = snooze.active
      ? [Date.parse(snooze.endsAt!)]
      : [];
    const quietHoursEnabled = this.suppression.getQuietHoursControl().enabled;
    for (const service of this.config.notifiers ?? []) {
      if (service.enabled === false) continue;
      const window = this.quietHoursClock.window(
        service.name,
        service.quietHours,
      );
      this.suppression.recordQuietWindow(service.name, window);
      if (quietHoursEnabled && window.nextChangeAt)
        boundaries.push(Date.parse(window.nextChangeAt));
    }
    if (boundaries.length)
      this.suppressionTimer = setTimeout(
        () => {
          if (this.stopping || this.reconcilingStartup) return;
          const current = this.suppression?.getSnooze();
          if (current?.active && Date.parse(current.endsAt!) <= Date.now())
            this.setSnooze(0, "expiry");
          else {
            this.reconcileSuppression();
            this.scheduleNextWake();
            this.requestDeliveryRun();
            this.emitChange("quiet_hours");
          }
        },
        Math.max(0, Math.min(...boundaries) - Date.now()),
      );
  }

  setSnooze(seconds: number, source = "dashboard"): void {
    if (!this.suppression || !this.database)
      throw new Error("Plugin is not started");
    // First commit the guard; no new external call can start after this point.
    this.suppression.setSnooze(seconds, source);
    this.reconcileSuppression();
    this.scheduleNextWake();
    this.requestDeliveryRun();
    publishSnooze(this.app, this.suppression.getSnooze());
    this.debug(
      `Snooze ${seconds ? "started/replaced" : "ended"}: source=${source}, seconds=${seconds}`,
    );
    this.emitChange("snooze");
  }

  setQuietHoursEnabled(enabled: boolean, source = "signalk-put"): void {
    if (!this.suppression || !this.database)
      throw new Error("Plugin is not started");
    this.suppression.setQuietHoursEnabled(enabled, source);
    this.reconcileSuppression();
    this.scheduleNextWake();
    this.requestDeliveryRun();
    publishQuietHoursControl(this.app, this.suppression.getQuietHoursControl());
    this.debug(
      `Quiet hours schedules ${enabled ? "enabled" : "disabled"}: source=${source}`,
    );
    this.emitChange("quiet_hours");
  }

  private async runScheduler(): Promise<void> {
    const repeatsCreated = this.suppressionReason()
      ? 0
      : (this.database?.processDueRepeats() ?? 0);
    this.reconcileSuppression();
    const summary = await this.scheduler?.runOnce();
    this.reconcileSuppression();
    if (summary?.processed && this.wyomingApi)
      this.reconcileWyomingAnnouncements(this.wyomingApi);
    if (summary?.processed) {
      const message = `Delivery batch: processed=${summary.processed}, succeeded=${summary.succeeded}, retryableFailures=${summary.retryableFailures}, terminalFailures=${summary.terminalFailures}`;
      if (summary.retryableFailures || summary.terminalFailures)
        this.app.error(`[alert-center] ${message}`);
      else this.debug(message);
    }
    if (this.connectivity && !this.hasEligibleConnectivityWork())
      this.connectivity.beginCooldown();
    this.scheduleNextDelivery();
    if (summary?.processed || repeatsCreated) this.emitChange("deliveries");
  }

  private requestDeliveryRun(): void {
    if (this.stopping || this.reconcilingStartup) return;
    if (this.deliveryRun) {
      this.deliveryRerunRequested = true;
      return;
    }
    if (this.deliveryImmediate || !this.scheduler || !this.database) return;
    const generation = this.runtimeGeneration;
    this.deliveryImmediate = setImmediate(() => {
      this.deliveryImmediate = undefined;
      if (generation !== this.runtimeGeneration || !this.database) return;
      const running = this.runScheduler();
      this.deliveryRun = running;
      void running
        .catch((error: unknown) =>
          this.reportAsyncError("Delivery scheduler failed", error),
        )
        .finally(() => {
          if (this.deliveryRun === running) this.deliveryRun = undefined;
          if (this.deliveryRerunRequested) {
            this.deliveryRerunRequested = false;
            this.requestDeliveryRun();
          }
        });
    });
  }

  private scheduleNextDelivery(): void {
    if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
    this.deliveryTimer = undefined;
    if (this.stopping) return;
    if (this.suppressionReason()) return;
    const dueAt = this.database?.nextDeliveryDueAt();
    if (!dueAt) return;
    const delay = Math.min(
      MAX_TIMER_DELAY,
      Math.max(0, dueAt.getTime() - Date.now()),
    );
    this.deliveryTimer = setTimeout(() => {
      this.deliveryTimer = undefined;
      this.requestDeliveryRun();
    }, delay);
  }

  private scheduleNextWake(): void {
    if (this.stopping || this.reconcilingStartup) return;
    this.connectivity?.cancelScheduledWake();
    if (!this.hasInternetStateProvider()) return;
    const nextWake = this.suppressionReason()
      ? undefined
      : this.database
          ?.listWakeRequests()
          .find((request) => this.canWakeForAlert(request.alertId));
    if (nextWake) this.connectivity?.scheduleWakeAt(nextWake.dueAt);
  }

  private scheduleNextActivation(): void {
    if (this.activationTimer) clearTimeout(this.activationTimer);
    this.activationTimer = undefined;
    if (this.stopping || this.reconcilingStartup) return;
    const dueAt = this.database?.nextActivationDueAt();
    if (!dueAt) return;
    const delay = Math.min(
      MAX_TIMER_DELAY,
      Math.max(0, dueAt.getTime() - Date.now()),
    );
    this.activationTimer = setTimeout(() => {
      this.activationTimer = undefined;
      this.database?.processDueActivations(new Date());
      this.scheduleNextActivation();
      this.requestDeliveryRun();
    }, delay);
  }

  private enqueueNotifications(entries: SignalKNotificationInput[]): void {
    let rejected = 0;
    for (const entry of entries) {
      if (this.isIgnoredPath(entry.path)) continue;
      // A republished notification is present even before it is ingested, or
      // if the queue rejects it.
      if (entry.kind !== "core")
        this.markSeenIfActive(entry.path, entry.value, entry.source);
      const sampled = {
        ...entry,
        messageSample: captureMessageSample(this.app, entry),
      };
      if (this.ingestionQueue.enqueue(sampled) === "rejected") {
        rejected += 1;
        if (entry.kind !== "core") this.legacySnapshotNeeded = true;
      }
    }
    if (
      rejected > 0 &&
      Date.now() - this.lastQueueWarningAt >= QUEUE_WARNING_INTERVAL_MS
    ) {
      this.lastQueueWarningAt = Date.now();
      const stats = this.ingestionQueue.stats();
      this.app.error(
        `[alert-center] Notification ingestion queue reached its ${stats.limit}-entry limit; rejected=${stats.rejected}, depth=${stats.depth}. Alert transitions may be missing.`,
      );
    }
    if (!this.reconcilingStartup) this.scheduleIngestionDrain();
  }

  private scheduleIngestionDrain(): void {
    if (
      this.ingestionImmediate ||
      !this.database ||
      (this.ingestionQueue.depth === 0 &&
        !this.legacySnapshotNeeded &&
        !this.checkMissingNotifications)
    )
      return;
    const generation = this.runtimeGeneration;
    this.ingestionImmediate = setImmediate(() => {
      this.ingestionImmediate = undefined;
      if (generation !== this.runtimeGeneration || !this.database) return;
      this.drainIngestionBatch();
    });
  }

  private drainIngestionBatch(): void {
    const entries = this.ingestionQueue.take(
      this.config.ingestion?.batchSize ?? DEFAULT_INGESTION_BATCH_SIZE,
    );
    let persisted = 0;
    for (const entry of entries) {
      try {
        if (this.ingestEntry(entry, new Date(), false)) persisted += 1;
      } catch (error) {
        if (entry.kind !== "core") this.legacySnapshotNeeded = true;
        this.reportAsyncError("Could not ingest Signal K notification", error);
      }
    }
    try {
      if (this.ingestionQueue.depth === 0) persisted += this.recoverLegacyGap();
      if (persisted > 0) this.afterIngestionBatch();
    } catch (error) {
      this.reportAsyncError("Could not schedule ingested notifications", error);
    } finally {
      this.scheduleIngestionDrain();
    }
  }

  private afterIngestionBatch(): void {
    this.reconcileSuppression();
    this.scheduleNextWake();
    this.scheduleNextActivation();
    this.requestDeliveryRun();
    this.emitChange("alerts");
  }

  private visibleDefinitions(): AlertDefinitionRecord[] {
    return this.db().listDefinitions({
      hideDormantZones: !serverManagesNotifications(this.app),
    });
  }

  private seedDefinitions(): void {
    if (!serverManagesNotifications(this.app)) return;
    this.policies().seedDefinitions(
      listConfiguredZones(this.app).filter(
        (zone) => !this.isIgnoredPath(`notifications.${zone.path}`),
      ),
    );
  }

  private runRetention(now = new Date()): void {
    if (!this.config.retention?.enabled || !this.database) return;
    const maxAgeDays = this.config.retention.maxAgeDays ?? 365;
    const batchSize = this.config.retention.batchSize ?? 100;
    const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000);
    const before = this.database.retentionStatus(cutoff);
    const deleted = this.database.pruneOccurrences(cutoff, batchSize);
    const after = this.database.retentionStatus(cutoff);
    this.retentionState = {
      lastRunAt: now,
      cutoff,
      eligibleOccurrences: before.eligibleOccurrences,
      deletedOccurrences: deleted.length,
      remainingEligibleOccurrences: after.eligibleOccurrences,
    };
    this.debug(
      `Retention cleanup: eligible=${before.eligibleOccurrences}, deleted=${deleted.length}, remaining=${after.eligibleOccurrences}`,
    );
    if (deleted.length) this.emitChange("retention");
  }

  private applyConnectivityPolicy(
    occurrence: AlertRecord,
    now: Date,
    schedule = true,
  ): void {
    if (
      occurrence.currentState === "cleared" ||
      (occurrence.coreAlert && !coreConditionActive(occurrence.coreAlert))
    ) {
      this.db().clearWakeDue(occurrence.id);
      if (schedule) this.scheduleNextWake();
      return;
    }
    if (occurrence.activationState === "suppressed") return;
    const eligibleAt = occurrence.activationDueAt ?? now;
    const wakeAt =
      occurrence.connectivity.mode === "wake"
        ? eligibleAt
        : occurrence.connectivity.mode === "wake_after"
          ? new Date(
              eligibleAt.getTime() +
                occurrence.connectivity.delaySeconds * 1000,
            )
          : undefined;
    if (!wakeAt) return;
    this.db().setWakeDue(occurrence.id, wakeAt, now);
    if (schedule) this.scheduleNextWake();
  }

  private ingestEntry(
    entry: SignalKNotificationInput,
    receivedAt = new Date(),
    schedule = true,
  ): AlertRecord | undefined {
    if (this.isIgnoredPath(entry.path)) return undefined;
    const normalized =
      entry.kind === "core" && isCoreAlert(entry.value)
        ? normalizeCoreAlert(entry.value)
        : normalizeNotification(
            entry.path,
            entry.value,
            entry.source,
            entry.sourceTimestamp,
          );
    normalized.messageSample = entry.messageSample;
    this.startupSeenSourceKeys?.add(normalized.sourceKey);
    const serviceHealth = isServiceHealthPath(normalized.path);
    const serviceHealthSource = serviceHealth
      ? (this.config.notifiers ?? []).find(
          (notifier) => serviceHealthPath(notifier.name) === normalized.path,
        )
      : undefined;
    const definitionId = this.policies().ensureDefinitionForAlert(normalized);
    const policy = this.policies().forDefinition(
      this.db().getDefinition(definitionId),
    );
    const configuredNotifiers = new Map(
      (this.config.notifiers ?? []).map((notifier) => [
        notifier.name,
        notifier,
      ]),
    );
    const notifierIds = (
      serviceHealth
        ? (serviceHealthSource?.failureNotifierIds ?? []).filter(
            (id) => id !== serviceHealthSource?.name,
          )
        : policy.notifierIds
    ).filter((id) => {
      const notifier = configuredNotifiers.get(id);
      return Boolean(notifier && notifier.enabled !== false);
    });
    const hasRemoteNotifier = notifierIds.some(
      (id) => configuredNotifiers.get(id)?.type !== "wyoming",
    );
    const notifierMinimumSeverity = (id: string): Severity => {
      const notifier = configuredNotifiers.get(id);
      return notifier?.minSeverity ?? "normal";
    };
    const occurrence = new AlertLifecycle(this.db(), []).ingest(
      normalized,
      policy.enabled ? notifierIds : [],
      receivedAt,
      {
        definitionId,
        activationDelaySeconds: serviceHealth
          ? 0
          : policy.activationDelaySeconds,
        // Local Wyoming speech must never wake an Internet connection by itself.
        connectivity: serviceHealth
          ? { mode: "queue" }
          : hasRemoteNotifier
            ? policy.connectivity
            : { mode: "queue" },
        minimumSeverity: serviceHealth ? "normal" : policy.minimumSeverity,
        oneTime: normalized.coreAlert
          ? normalized.coreAlert.latching
          : serviceHealth
            ? false
            : policy.oneTime,
        notifierRepeatIntervals: Object.fromEntries(
          notifierIds.map((id) => [
            id,
            serviceHealth ? 0 : (policy.notifierRepeatIntervals[id] ?? 0),
          ]),
        ),
        notifierMinimumSeverities: Object.fromEntries(
          notifierIds.map((id) => [
            id,
            serviceHealth ? "normal" : notifierMinimumSeverity(id),
          ]),
        ),
        resolvingNotifierIds: notifierIds.filter(
          (id) =>
            configuredNotifiers.get(id)?.type !== "wyoming" ||
            (policy.speechEnabled && policy.speechAnnounceClear),
        ),
        acknowledgingNotifierIds: notifierIds.filter(
          (id) => configuredNotifiers.get(id)?.type === "pagerduty",
        ),
        speechTemplate: serviceHealth
          ? this.config.defaults?.speechTemplate
          : policy.speechTemplate,
        soundEnabled: serviceHealth
          ? (this.config.defaults?.soundEnabled ?? true)
          : policy.soundEnabled,
        soundId: serviceHealth ? undefined : policy.soundId,
        speechEnabled: serviceHealth
          ? (this.config.defaults?.speechEnabled ?? true)
          : policy.speechEnabled,
        speechMinimumSeverity: serviceHealth
          ? (this.config.defaults?.speechMinimumSeverity ?? "warn")
          : policy.speechMinimumSeverity,
      },
    );
    if (
      !normalized.coreAlert &&
      this.updateNormalSources(definitionId, entry) &&
      !occurrence &&
      !this.reconcilingStartup
    )
      this.emitChange("definitions");
    if (!occurrence) return undefined;
    this.applyConnectivityPolicy(occurrence, receivedAt, schedule);
    if (schedule) this.afterIngestionBatch();
    return occurrence;
  }

  private markSeenIfActive(
    path: string,
    value: unknown,
    source: string | undefined,
  ): void {
    if (
      this.startupSeenSourceKeys &&
      normalizeNotification(path, value, source).state === "active"
    )
      this.startupSeenSourceKeys.add(notificationSourceKey(path, source));
  }

  /**
   * Signal K does not keep notifications across a restart, and it starts data
   * providers only after plugins. Once producers have had the grace period to
   * republish, close stored legacy occurrences that nothing republished,
   * without inferring recovery.
   */
  private scheduleMissingSweep(generation: number): void {
    const graceSeconds =
      this.config.ingestion?.startupGraceSeconds ??
      DEFAULT_STARTUP_GRACE_SECONDS;
    this.startupGraceTimer = setTimeout(() => {
      this.startupGraceTimer = undefined;
      const seen = this.startupSeenSourceKeys;
      this.startupSeenSourceKeys = undefined;
      if (!seen || !this.database || generation !== this.runtimeGeneration)
        return;
      try {
        const closed = this.database.closeUnseenLegacyOccurrences(
          seen,
          new Date(),
          this.isIgnoredPath,
        );
        const listed = closed
          .slice(0, MISSING_SWEEP_LOG_LIMIT)
          .map((item) => item.sourceKey)
          .join(", ");
        const more =
          closed.length > MISSING_SWEEP_LOG_LIMIT
            ? ` and ${closed.length - MISSING_SWEEP_LOG_LIMIT} more`
            : "";
        this.debug(
          `Startup grace period ended: closed ${closed.length} notification(s) not republished within ${graceSeconds}s${closed.length ? `: ${listed}${more}` : ""}`,
        );
        if (closed.length) this.afterIngestionBatch();
      } catch (error) {
        this.reportAsyncError(
          "Closing notifications missing after startup failed",
          error,
        );
      }
    }, graceSeconds * 1000);
  }

  private updateNormalSources(
    definitionId: string,
    entry: SignalKNotificationInput,
  ): boolean {
    const wasNormal = this.normalSources.has(definitionId);
    const sources =
      this.normalSources.get(definitionId) ?? new Set<string | undefined>();
    const wasCleared = this.clearedDefinitions.has(definitionId);
    const state = (entry.value as { state?: unknown } | null)?.state;
    if (normalizeSeverity(state) === "normal") sources.add(entry.source);
    else sources.delete(entry.source);
    if (entry.value === null || state === "cleared")
      this.clearedDefinitions.add(definitionId);
    else this.clearedDefinitions.delete(definitionId);
    if (sources.size) this.normalSources.set(definitionId, sources);
    else this.normalSources.delete(definitionId);
    return (
      wasNormal !== Boolean(sources.size) ||
      wasCleared !== this.clearedDefinitions.has(definitionId)
    );
  }

  private legacySnapshot() {
    return iterateSnapshotNotificationEntries(
      this.app.getPath(`${this.app.selfContext}.notifications`),
    );
  }

  private ingestSnapshotEntry(entry: SignalKNotificationInput): void {
    this.ingestEntry(
      { ...entry, messageSample: captureMessageSample(this.app, entry) },
      new Date(),
      false,
    );
  }

  private recoverLegacyGap(): number {
    if (!this.legacySnapshotNeeded && !this.checkMissingNotifications) return 0;
    const missingOnly = !this.legacySnapshotNeeded;
    this.checkMissingNotifications = false;
    this.legacySnapshotNeeded = false;
    let recovered = 0;
    const stored = missingOnly ? this.db().activeLegacyPayloads() : undefined;
    for (const entry of this.legacySnapshot()) {
      if (stored) {
        const key = notificationSourceKey(entry.path, entry.source);
        if (stored.has(key)) {
          if (stored.get(key) === JSON.stringify(entry.value)) continue;
        } else if (
          normalizeNotification(entry.path, entry.value, entry.source).state !==
          "active"
        ) {
          continue;
        }
      }
      this.ingestSnapshotEntry(entry);
      recovered++;
    }
    return recovered;
  }

  private async reconcileStartup(generation: number): Promise<void> {
    if (!this.database || generation !== this.runtimeGeneration) return;
    const startedAt = Date.now();
    this.seedDefinitions();
    const coreApi = coreAlertsApi(this.app);
    if (coreApi) {
      // list() is authoritative: the model retains terminal snapshots at alerts.*.
      const active = this.coreStartupSnapshot ?? [];
      const activeIds = new Set(active.map((alert) => alert.id));
      for (const alert of active)
        this.ingestEntry(coreAlertEntry(alert), new Date(), false);
      const missing = this.db()
        .db.prepare(
          "SELECT id FROM alert_occurrences WHERE core_alert_id IS NOT NULL AND current_state='active'",
        )
        .all();
      for (const row of missing) {
        const previous = this.db().getAlert(String(row.id));
        if (!previous.coreAlert || activeIds.has(previous.coreAlert.id))
          continue;
        this.ingestEntry(
          coreAlertEntry({
            ...previous.coreAlert,
            state: "normal",
            condition: false,
            stateChangedAt: new Date().toISOString(),
          }),
          new Date(),
          false,
        );
        this.db().recordOccurrenceEvent(
          previous.id,
          "core_missing_on_startup",
          { reason: "unclassified" },
        );
      }
    }
    let snapshotEntries = 0;
    for (const entry of this.legacySnapshot()) {
      if (!this.database || generation !== this.runtimeGeneration) return;
      this.ingestSnapshotEntry(entry);
      snapshotEntries += 1;
      if (snapshotEntries % 50 === 0)
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (!this.database || generation !== this.runtimeGeneration) return;
    // Apply queued transitions before activation/wake/send. A condition may have
    // ended after the snapshot while its persisted activation deadline elapsed.
    while (this.ingestionQueue.depth > 0) {
      const queued = this.ingestionQueue.take(
        this.config.ingestion?.batchSize ?? DEFAULT_INGESTION_BATCH_SIZE,
      );
      for (const entry of queued) this.ingestEntry(entry, new Date(), false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!this.database || generation !== this.runtimeGeneration) return;
    }
    this.recoverLegacyGap();
    snapshotEntries += this.coreStartupSnapshot?.length ?? 0;
    this.coreStartupSnapshot = undefined;
    const queuedCount = this.ingestionQueue.stats().received;
    this.reconcilingStartup = false;
    this.database.processDueActivations();
    if (snapshotEntries > 0 || queuedCount > 0) this.afterIngestionBatch();
    else {
      this.scheduleNextWake();
      this.scheduleNextActivation();
      this.requestDeliveryRun();
    }
    this.scheduleIngestionDrain();
    this.runRetention();
    const completedAt = new Date();
    this.reconciliationState = {
      state: "complete",
      startedAt: this.reconciliationState.startedAt,
      completedAt,
      durationMs: Date.now() - startedAt,
      snapshotEntries,
      queuedEntries: queuedCount,
    };
    this.app.setPluginStatus(this.statusMessage());
    this.scheduleMissingSweep(generation);
    this.debug(
      `Startup reconciliation complete: snapshotEntries=${snapshotEntries}, queuedEntries=${queuedCount}, durationMs=${Date.now() - startedAt}`,
    );
  }

  private definitionView(definition: AlertDefinitionRecord): DefinitionView {
    const metadata =
      definition.metadata && typeof definition.metadata === "object"
        ? (definition.metadata as Record<string, unknown>)
        : {};
    const policy = this.policies().forDefinition(definition);
    const stats = this.db().definitionStats(definition.id);
    return {
      ...definition,
      reportedClear: this.clearedDefinitions.has(definition.id) || undefined,
      reportedNormal: this.normalSources.has(definition.id) || undefined,
      description:
        typeof metadata.description === "string"
          ? metadata.description
          : undefined,
      zone: typeof metadata.zone === "string" ? metadata.zone : undefined,
      oneTime: policy.oneTime,
      ...stats,
      policy,
    };
  }

  private occurrenceView(occurrence: AlertRecord, includeAttempts = false) {
    return {
      ...occurrence,
      state: occurrence.currentState,
      startedAt: occurrence.firstSeenAt,
      oneTime: occurrence.oneTime,
      deliveries: this.db()
        .listDeliveriesForAlert(occurrence.id)
        .map((delivery) => ({
          ...delivery,
          playback: this.db().listWyomingPlaybacks(delivery.id),
          ...(includeAttempts
            ? { attempts: this.db().listDeliveryAttempts(delivery.id) }
            : {}),
        })),
    };
  }

  private deliveryView(delivery: DeliveryRecord) {
    const occurrence = delivery.alert
      ? undefined
      : this.getOccurrence(delivery.alertId);
    let definition: AlertDefinitionRecord | undefined;
    if (occurrence?.definitionId) {
      try {
        definition = this.db().getDefinition(occurrence.definitionId);
      } catch {
        definition = undefined;
      }
    }
    const notifier = (this.config.notifiers ?? []).find(
      (item) => item.name === delivery.transportInstanceId,
    );
    return {
      ...delivery,
      playback: this.db().listWyomingPlaybacks(delivery.id),
      alert:
        delivery.alert ??
        (occurrence
          ? {
              occurrenceId: occurrence.id,
              occurrenceNumber: occurrence.occurrenceNumber,
              definitionId: occurrence.definitionId,
              name: definition?.name ?? occurrence.path,
              path: occurrence.path,
              message: occurrence.message,
              location: occurrence.location,
              severity: occurrence.maxSeverity,
              startedAt: occurrence.firstSeenAt,
            }
          : undefined),
      service: {
        id: delivery.transportInstanceId,
        name: delivery.transportInstanceId,
        type: notifier?.type ?? "unknown",
      },
    };
  }

  private recordWyomingAnnouncement(
    deliveryId: string,
    kind: WyomingAnnouncementContent["kind"],
    snapshot: WyomingAnnouncementSnapshot,
  ): void {
    if (!this.database) return;
    this.database.recordWyomingPlayback(deliveryId, kind, snapshot);
    this.emitChange("wyoming_playback");
  }

  private reconcileWyomingAnnouncements(api: WyomingAnnouncementApi): void {
    if (!this.database || !api.getAnnouncement) return;
    const notifierIds = (this.config.notifiers ?? [])
      .filter(
        (notifier) => notifier.enabled !== false && notifier.type === "wyoming",
      )
      .map((notifier) => notifier.name);
    for (const delivery of this.database.listWyomingDeliveryCandidates(
      notifierIds,
    )) {
      for (const value of delivery.remoteId?.split(",") ?? []) {
        const separator = value.indexOf(":");
        const kind = value.slice(0, separator);
        const announcementId = value.slice(separator + 1);
        if (
          separator < 1 ||
          (kind !== "sound" && kind !== "speech") ||
          !announcementId
        )
          continue;
        const snapshot = api.getAnnouncement(announcementId);
        if (snapshot)
          this.database.recordWyomingPlayback(delivery.id, kind, snapshot);
        else if (!this.database.getWyomingPlayback(announcementId))
          this.database.recordWyomingPlayback(delivery.id, kind, {
            id: announcementId,
            state: "unknown",
            targets: {},
          });
      }
    }
    for (const playback of this.database.listIncompleteWyomingPlaybacks()) {
      const snapshot = api.getAnnouncement(playback.announcementId);
      if (snapshot)
        this.database.recordWyomingPlayback(
          playback.deliveryId,
          playback.kind,
          snapshot,
        );
      else
        this.database.markWyomingPlaybackUnknown(
          playback.announcementId,
          "signalk-wyoming no longer has this announcement after restart",
        );
    }
    this.emitChange("wyoming_playback");
  }

  private page<T extends { id: string }>(
    items: T[],
    limit: number,
    cursor?: string,
  ) {
    const index = cursor ? items.findIndex((item) => item.id === cursor) : -1;
    const start = cursor ? (index < 0 ? items.length : index + 1) : 0;
    const selected = items.slice(start, start + limit);
    return {
      items: selected,
      nextCursor:
        start + limit < items.length ? selected.at(-1)?.id : undefined,
    };
  }

  private getDefinition(id: string): DefinitionView | undefined {
    try {
      return this.definitionView(this.db().getDefinition(id));
    } catch {
      return undefined;
    }
  }

  private getOccurrence(id: string): AlertRecord | undefined {
    try {
      return this.db().getAlert(id);
    } catch {
      return undefined;
    }
  }

  private async upstreamAction(
    occurrence: AlertRecord,
    action: "acknowledge" | "silence",
  ): Promise<Pick<ActionResult, "upstream" | "message">> {
    if (!occurrence.notificationId) return { upstream: "not_requested" };
    try {
      if (occurrence.coreAlert) {
        const api = coreAlertsApi(this.app);
        if (!api)
          return {
            upstream: "unsupported",
            message: "The server does not expose the core alerts API",
          };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const operation =
            action === "acknowledge"
              ? api.acknowledge(occurrence.coreAlert.id)
              : api.silence(occurrence.coreAlert.id);
          const result = await Promise.race([
            operation,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error("UPSTREAM_ACTION_TIMEOUT")),
                UPSTREAM_ACTION_TIMEOUT_MS,
              );
            }),
          ]);
          const terminal = "cleared" in result && result.cleared;
          const snapshot = "alert" in result ? result.alert : result;
          if (snapshot) this.ingestEntry(coreAlertEntry(snapshot));
          else if (terminal) {
            const now = new Date();
            const normalized = normalizeCoreAlert({
              ...occurrence.coreAlert,
              state: "normal",
              clearReason: "acknowledged",
              condition: false,
              silenced: false,
              silencedUntil: undefined,
              stateChangedAt: now.toISOString(),
              acknowledgedAt: now.toISOString(),
            });
            normalized.coreResolutionConfirmed = true;
            const updated = this.db().ingest(normalized, [], now);
            if (updated) this.applyConnectivityPolicy(updated, now);
            this.afterIngestionBatch();
          }
          const confirmed =
            terminal ||
            (action === "acknowledge"
              ? snapshot?.state === "acknowledged"
              : snapshot?.silenced);
          return confirmed
            ? { upstream: "applied" }
            : {
                upstream: "failed",
                message: `Signal K did not confirm ${action}`,
              };
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      const notificationId = occurrence.notificationId as NotificationId;
      const alarm = this.app.notifications.getId(notificationId) as
        | {
            value?: {
              status?: {
                canAcknowledge?: boolean;
                canSilence?: boolean;
              };
            };
          }
        | undefined;
      const supported =
        action === "acknowledge"
          ? alarm?.value?.status?.canAcknowledge
          : alarm?.value?.status?.canSilence;
      if (!supported)
        return {
          upstream: "unsupported",
          message: `Signal K does not allow ${action} for this notification`,
        };
      const operation = (
        this.app.notifications[action] as (
          id: NotificationId,
        ) => unknown | Promise<unknown>
      )(notificationId);
      if (
        operation &&
        typeof (operation as PromiseLike<unknown>).then === "function"
      )
        await Promise.race([
          Promise.resolve(operation),
          new Promise<never>((_resolve, reject) =>
            setTimeout(
              () => reject(new Error("UPSTREAM_ACTION_TIMEOUT")),
              UPSTREAM_ACTION_TIMEOUT_MS,
            ),
          ),
        ]);
      const refreshed = this.app.notifications.getId(notificationId);
      const confirmed =
        action === "acknowledge"
          ? refreshed?.value.status?.acknowledged
          : refreshed?.value.status?.silenced;
      if (!confirmed)
        return {
          upstream: "failed",
          message: `Signal K did not confirm ${action}`,
        };
      return { upstream: "applied" };
    } catch (error) {
      if (error instanceof Error && error.message === "UPSTREAM_ACTION_TIMEOUT")
        return {
          upstream: "timed_out",
          message: `Signal K ${action} timed out after ${UPSTREAM_ACTION_TIMEOUT_MS / 1000} seconds`,
        };
      return {
        upstream: "failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private repository(): AlertCenterRepository {
    return {
      listDefinitions: (query: DefinitionQuery) => {
        let items = this.visibleDefinitions().map((item) =>
          this.definitionView(item),
        );
        if (query.sourceType)
          items = items.filter((item) => item.sourceType === query.sourceType);
        if (query.zone)
          items = items.filter((item) => item.zone === query.zone);
        if (query.enabled !== undefined)
          items = items.filter((item) => item.policy.enabled === query.enabled);
        return this.page(items, query.limit, query.cursor);
      },
      getDefinition: (id) => this.getDefinition(id),
      updatePolicy: (id: string, patch: AlertPolicyPatch) => {
        const discovered = patch.rule ? ruleDefinition(patch.rule) : undefined;
        const stored = this.getDefinition(id);
        const current =
          stored ?? (discovered ? this.definitionView(discovered) : undefined);
        if (!current) return undefined;
        const previousOverrides = new Set(current.policy.overriddenFields);
        const changedFields: AlertPolicyField[] = [];
        if (patch.enabled !== undefined) changedFields.push("enabled");
        if (patch.oneTime !== undefined) changedFields.push("oneTime");
        if (patch.minimumSeverity !== undefined)
          changedFields.push("minimumSeverity");
        if (patch.activationDelaySeconds !== undefined)
          changedFields.push("activationDelaySeconds");
        if (patch.connectivity !== undefined)
          changedFields.push("connectivity");
        if (
          patch.notifierIds !== undefined ||
          patch.notifierRepeatOverrides !== undefined
        )
          changedFields.push("notifierIds");
        if (patch.soundEnabled !== undefined)
          changedFields.push("soundEnabled");
        if (patch.soundId !== undefined) changedFields.push("soundId");
        if (patch.speechEnabled !== undefined)
          changedFields.push("speechEnabled");
        if (patch.speechMinimumSeverity !== undefined)
          changedFields.push("speechMinimumSeverity");
        if (patch.speechTemplate !== undefined)
          changedFields.push("speechTemplate");
        if (patch.speechAnnounceClear !== undefined)
          changedFields.push("speechAnnounceClear");
        const overrideFields = patch.overrideFields
          ? [...patch.overrideFields]
          : [...new Set([...previousOverrides, ...changedFields])];
        if (overrideFields.length === 0) {
          if (discovered) this.db().upsertDefinition(discovered);
          this.db().clearPolicy(id);
          const inherited = this.getDefinition(id);
          this.debug(
            `Reset alert policy to global defaults: definitionId=${id}`,
          );
          this.emitChange("policy");
          return inherited;
        }
        this.db().setPolicy(
          id,
          {
            enabled: patch.enabled ?? current.policy.enabled,
            oneTime: patch.oneTime ?? current.policy.oneTime,
            minimumSeverity:
              patch.minimumSeverity ?? current.policy.minimumSeverity,
            activationDelaySeconds:
              patch.activationDelaySeconds ??
              current.policy.activationDelaySeconds,
            connectivity: patch.connectivity ?? current.policy.connectivity,
            notifierIds: patch.notifierIds ?? current.policy.notifierIds,
            notifierRepeatOverrides:
              patch.notifierRepeatOverrides ??
              current.policy.notifierRepeatOverrides,
            soundEnabled: patch.soundEnabled ?? current.policy.soundEnabled,
            soundId: patch.soundId ?? current.policy.soundId,
            speechEnabled: patch.speechEnabled ?? current.policy.speechEnabled,
            speechMinimumSeverity:
              patch.speechMinimumSeverity ??
              current.policy.speechMinimumSeverity,
            speechTemplate:
              patch.speechTemplate ?? current.policy.speechTemplate,
            speechAnnounceClear:
              patch.speechAnnounceClear ?? current.policy.speechAnnounceClear,
            overrideFields,
          },
          new Date(),
          discovered,
        );
        const updated = this.getDefinition(id);
        this.debug(`Updated alert policy: definitionId=${id}`);
        this.emitChange("policy");
        return updated;
      },
      resetPolicy: (id: string) => {
        const current = this.getDefinition(id);
        if (!current) return undefined;
        this.db().clearPolicy(id);
        const updated = this.getDefinition(id);
        this.debug(`Reset alert policy to global defaults: definitionId=${id}`);
        this.emitChange("policy");
        return updated;
      },
      deleteDefinition: (id: string) => {
        const result = this.db().deleteDefinition(id);
        if (result === "deleted") {
          this.normalSources.delete(id);
          this.clearedDefinitions.delete(id);
          this.scheduleNextWake();
          this.scheduleNextActivation();
          this.scheduleNextDelivery();
          this.debug(`Removed stored alert: definitionId=${id}`);
          this.emitChange("definition");
        }
        return result;
      },
      listOccurrences: (query: OccurrenceQuery) => {
        const page = this.db().queryOccurrences(query);
        return {
          items: page.items.map((item) => this.occurrenceView(item)),
          nextCursor: page.nextCursor,
        };
      },
      getOccurrence: (id) => {
        const occurrence = this.getOccurrence(id);
        return occurrence ? this.occurrenceView(occurrence, true) : undefined;
      },
      listOccurrenceEvents: (id: string, query: EventQuery) => {
        if (!this.getOccurrence(id)) return undefined;
        let items = this.db()
          .listAlertEvents(id)
          .sort(
            (left, right) =>
              right.occurredAt.getTime() - left.occurredAt.getTime() ||
              right.id - left.id,
          )
          .map((event) => ({
            id: String(event.id),
            occurrenceId: event.alertId,
            eventType: event.eventType,
            occurredAt: event.occurredAt,
            payload: event.payload,
            messageSample: event.messageSample,
            location: event.location,
          }));
        if (query.eventType)
          items = items.filter((event) => event.eventType === query.eventType);
        return this.page(items, query.limit, query.cursor);
      },
      listAlertHistory: (query) => this.db().queryAlertHistory(query),
      listDeliveries: (query) => {
        const page = this.db().queryDeliveries(
          query.limit,
          query.cursor,
          query.includeTotal,
          {
            search: query.search,
            state: query.state,
            severity: query.severity,
            from: query.from,
            to: query.to,
          },
        );
        return {
          items: page.items.map((delivery) => this.deliveryView(delivery)),
          nextCursor: page.nextCursor,
          total: page.total,
        };
      },
      getDelivery: (id) => {
        const delivery = this.db().getDelivery(id);
        return delivery ? this.deliveryView(delivery) : undefined;
      },
      listDeliveryAttempts: (id, query) =>
        this.db().queryDeliveryAttempts(id, query.limit, query.cursor),
      retryDelivery: (id) => {
        const result = this.db().retryDelivery(id);
        if (result === "scheduled") {
          this.debug(`Retrying delivery: deliveryId=${id}`);
          this.requestDeliveryRun();
          this.emitChange("deliveries");
        }
        return result;
      },
      deleteFailedDelivery: (id) => {
        const result = this.db().deleteFailedDelivery(id);
        if (result === "deleted") {
          this.scheduleNextDelivery();
          this.scheduleNextWake();
          if (this.connectivity && this.db().pendingDeliveryCount() === 0)
            this.connectivity.beginCooldown();
          this.debug(`Deleted failed delivery: deliveryId=${id}`);
          this.emitChange("deliveries");
        }
        return result;
      },
      deleteFailedDeliveries: () => {
        const count = this.db().deleteFailedDeliveries();
        if (count) {
          this.scheduleNextDelivery();
          this.scheduleNextWake();
          if (this.connectivity && this.db().pendingDeliveryCount() === 0)
            this.connectivity.beginCooldown();
          this.debug(`Deleted failed deliveries: count=${count}`);
          this.emitChange("deliveries");
        }
        return count;
      },
      acknowledgeOccurrence: async (id) => {
        const occurrence = this.getOccurrence(id);
        if (!occurrence) return false;
        if (occurrence.currentState !== "active") return "inactive";
        const upstream = await this.upstreamAction(occurrence, "acknowledge");
        if (!occurrence.coreAlert) this.db().acknowledgeAlert(id);
        this.requestDeliveryRun();
        this.db().recordOccurrenceEvent(
          id,
          `upstream_acknowledge_${upstream.upstream}`,
          {
            message: upstream.message,
          },
        );
        this.debug(
          `Acknowledged occurrence: occurrenceId=${id}, upstream=${upstream.upstream}`,
        );
        this.emitChange("occurrence");
        return {
          status:
            occurrence.coreAlert && upstream.upstream !== "applied"
              ? "failed"
              : "acknowledged",
          ...upstream,
        };
      },
      silenceOccurrence: async (id) => {
        const occurrence = this.getOccurrence(id);
        if (!occurrence) return false;
        if (occurrence.currentState !== "active") return "inactive";
        const upstream = await this.upstreamAction(occurrence, "silence");
        if (!occurrence.coreAlert) this.db().silenceAlert(id);
        this.db().recordOccurrenceEvent(
          id,
          `upstream_silence_${upstream.upstream}`,
          {
            message: upstream.message,
          },
        );
        this.debug(
          `Silenced occurrence: occurrenceId=${id}, upstream=${upstream.upstream}`,
        );
        this.emitChange("occurrence");
        return {
          status:
            occurrence.coreAlert && upstream.upstream !== "applied"
              ? "failed"
              : "silenced",
          ...upstream,
        };
      },
    };
  }

  start(options: PluginConfig): void {
    validateConfig(options);
    if (this.database)
      throw new Error(
        "Signal K Alert Center is already started; stop it before starting again",
      );
    this.stopping = false;
    const generation = ++this.runtimeGeneration;
    this.startCount += 1;
    this.debug(
      `Starting: configuredServices=${options.notifiers?.length ?? 0}, deliveryBatchSize=${options.delivery?.batchSize ?? 50}, deliveryConcurrency=${options.delivery?.concurrency ?? 4}, connectivity=${options.connectivity?.enabled ? "enabled" : "disabled"}`,
    );
    this.config = options;
    this.isIgnoredPath = ignoredPathMatcher(options.ignoredPaths);
    this.navigationState = undefined;
    this.lastSnoozeEffectiveness = undefined;
    if (options.snooze?.onlyWhenAnchoredOrMoored) {
      const snapshot = navigationStateSnapshot(
        this.app.getSelfPath?.("navigation.state" as Path),
      );
      if (snapshot) this.navigationState = snapshot;
    }
    this.serviceHealthFingerprints.clear();
    this.database = new AlertDatabase(this.databasePath(options));
    this.suppression = new SuppressionStore(this.database);
    if (this.database.migrationApplied)
      this.debug("Migrated the database without removing stored alert data");
    this.database.configureResolvingNotifiers(
      (options.notifiers ?? [])
        .filter(
          (notifier) =>
            notifier.enabled !== false && notifier.type === "pagerduty",
        )
        .map((notifier) => notifier.name),
    );
    this.policy = new AlertPolicyResolver(this.database, options);
    this.reconcilingStartup = true;
    this.startupSeenSourceKeys = new Set();
    this.reconciliationState = { state: "running", startedAt: new Date() };
    this.ingestionQueue = new BoundedIngestionQueue(
      options.ingestion?.queueLimit ?? DEFAULT_INGESTION_QUEUE_LIMIT,
    );
    this.lastQueueWarningAt = 0;

    this.transports = new Map<string, NotificationTransport>();
    const propertyApp = this.app as ServerAPI & PropertyValueApp;
    if (
      (options.notifiers ?? []).some(
        (notifier) => notifier.enabled !== false && notifier.type === "wyoming",
      ) &&
      typeof propertyApp.onPropertyValues === "function"
    ) {
      const unsubscribe = propertyApp.onPropertyValues(
        "signalk-wyoming.announcements.api",
        (history) => {
          const candidate = [...history]
            .reverse()
            .map((entry) => entry?.value)
            .find((value): value is WyomingAnnouncementApi =>
              Boolean(
                value &&
                typeof value === "object" &&
                (value as WyomingAnnouncementApi).version === 1 &&
                typeof (value as WyomingAnnouncementApi).announce ===
                  "function",
              ),
            );
          if (!candidate) return;
          this.wyomingAnnouncementUnsubscribe?.();
          this.wyomingApi = candidate;
          this.wyomingAnnouncementUnsubscribe = candidate.onAnnouncementEvent?.(
            (event) => {
              const playback = this.database?.getWyomingPlayback(
                event.announcementId,
              );
              const snapshot = candidate.getAnnouncement?.(
                event.announcementId,
              );
              if (playback && snapshot)
                this.recordWyomingAnnouncement(
                  playback.deliveryId,
                  playback.kind,
                  snapshot,
                );
            },
          );
          this.debug("Connected to signalk-wyoming announcement API");
          this.reconcileWyomingAnnouncements(candidate);
          this.reconcileSuppression();
          this.requestDeliveryRun();
        },
      );
      this.wyomingUnsubscribe =
        typeof unsubscribe === "function" ? unsubscribe : undefined;
    }
    for (const notifier of options.notifiers ?? []) {
      if (notifier.enabled === false) continue;
      if (notifier.type === "ntfy")
        this.transports.set(
          notifier.name,
          new NtfyTransport({
            server: String(notifier.server),
            topic: String(notifier.topic),
            token: notifier.token ? String(notifier.token) : undefined,
          }),
        );
      if (notifier.type === "pagerduty")
        this.transports.set(
          notifier.name,
          new PagerDutyTransport(String(notifier.routingKey)),
        );
      if (notifier.type === "discord")
        this.transports.set(
          notifier.name,
          new DiscordTransport(String(notifier.webhookUrl)),
        );
      if (notifier.type === "pushover")
        this.transports.set(notifier.name, new PushoverTransport(notifier));
      if (notifier.type === "telegram")
        this.transports.set(
          notifier.name,
          new TelegramTransport({
            botToken: notifier.botToken,
            chatId: notifier.chatId,
            messageThreadId: notifier.messageThreadId,
            disableNotification: notifier.disableNotification,
          }),
        );
      if (notifier.type === "wyoming")
        this.transports.set(
          notifier.name,
          new WyomingTransport({
            api: () => this.wyomingApi,
            canAnnounce: (id) =>
              !(id && this.suppression?.interruptedAudio(id)) &&
              !this.suppressionReason(
                id ? this.database?.getDelivery(id) : undefined,
              ),
            onAccepted: (snapshot, id) => this.cancelAnnouncement(snapshot, id),
            targets: notifier.targets,
            voice: notifier.voice,
            urgentAt: notifier.urgentAt,
            sounds: notifier.sounds,
            onAnnouncement: (deliveryId, kind, snapshot) =>
              this.recordWyomingAnnouncement(deliveryId, kind, snapshot),
            definitionName: (definitionId) => {
              if (!definitionId) return undefined;
              try {
                return this.database?.getDefinition(definitionId).name;
              } catch {
                return undefined;
              }
            },
          }),
        );
    }
    const serverSettings = (
      this.app as ServerAPI & { config?: { settings?: { port?: number } } }
    ).config?.settings;
    const unitResolver = new ServerDisplayUnits(
      `http://127.0.0.1:${Number(process.env.PORT) || serverSettings?.port || 3000}`,
      (message) => this.debug(message),
    );
    this.scheduler = new DeliveryScheduler(
      this.database,
      this.transports,
      {
        initialSeconds: options.retry?.initialSeconds ?? 10,
        maxSeconds: options.retry?.maxSeconds ?? 1800,
        multiplier: options.retry?.multiplier ?? 2,
        jitter: options.retry?.jitter ?? 0.2,
      },
      {
        messageTemplates: new Map(
          (options.notifiers ?? []).flatMap((service) =>
            service.type !== "wyoming" && service.messageTemplate?.trim()
              ? [[service.name, service.messageTemplate] as const]
              : [],
          ),
        ),
        beforeSend: (delivery) => this.maySend(delivery),
        batchSize: options.delivery?.batchSize ?? 50,
        concurrency: options.delivery?.concurrency ?? 4,
        requestTimeoutSeconds: options.delivery?.requestTimeoutSeconds ?? 15,
        unitMetadata: (notificationPath) => {
          const path = notificationPath.replace(/^notifications\./, "");
          const metadata = this.app.getPath(
            `${this.app.selfContext}.` + path + ".meta",
          );
          const schema = this.app.getMetadata?.(`vessels.self.${path}`);
          return unitResolver.resolve(path, {
            ...schema,
            ...(metadata && typeof metadata === "object" ? metadata : {}),
          });
        },
      },
    );
    this.internet = new InternetAvailabilityMonitor((status) =>
      this.onInternetAvailability(status),
    );
    const internetSnapshot = internetStateSnapshot(
      this.app.getSelfPath?.(INTERNET_STATE_PATH as Path),
    );
    if (internetSnapshot) this.internet.observe(internetSnapshot);
    const switchConfig = options.connectivity?.switch;
    if (options.connectivity?.enabled && switchConfig)
      this.connectivity = new ConnectivityManager(
        createSignalKSwitch(
          this.app,
          switchConfig.path,
          switchConfig.onValue,
          switchConfig.offValue,
        ),
        (options.connectivity.idleCooldownSeconds ?? 300) * 1000,
        () => this.internet!.checkNow(),
        (options.connectivity.bootTimeoutSeconds ?? 240) * 1000,
        (options.connectivity.internetCheckIntervalSeconds ?? 5) * 1000,
        () => ({
          pendingDelivery: this.hasEligibleConnectivityWork(),
          activeWakeAlert: Boolean(
            this.database
              ?.listWakeRequests()
              .some((request) => this.canWakeForAlert(request.alertId)),
          ),
          scheduledWake: Boolean(
            this.database
              ?.listWakeRequests()
              .some((request) => this.canWakeForAlert(request.alertId)),
          ),
          sendInFlight: this.scheduler?.isRunning ?? false,
        }),
        () =>
          Boolean(
            this.hasInternetStateProvider() &&
            this.database
              ?.listWakeRequests()
              .some((request) => this.canWakeForAlert(request.alertId)),
          ),
        {
          onSessionChange: (session) =>
            this.database?.saveConnectivitySession(session),
        },
      );

    if (this.connectivity) {
      const stored = this.database.getConnectivitySession();
      const session: ConnectivitySessionSnapshot | undefined =
        stored && connectivityStates.includes(stored.state as ConnectivityState)
          ? {
              ...stored,
              state: stored.state as ConnectivityState,
            }
          : undefined;
      void this.connectivity
        .recover(session)
        .catch((error: unknown) =>
          this.reportAsyncError("Could not recover connectivity state", error),
        );
    }

    const waitingForConnectivity = this.database.waitingForConnectivityCount();
    if (waitingForConnectivity > 0) {
      if (this.internet.available !== false) {
        this.database.resumeWaitingForConnectivity();
        this.debug(
          `Internet state is ${this.internet.state}: returned ${waitingForConnectivity} delivery(s) to the normal retry schedule`,
        );
      }
    }

    this.reconcileSuppression();
    if (typeof this.app.registerPutHandler === "function")
      registerSnoozePuts(
        this.app,
        () => this.suppression!.getSnooze(),
        (seconds, source) => this.setSnooze(seconds, source),
      );
    if (typeof this.app.registerPutHandler === "function")
      registerQuietHoursPut(
        this.app,
        () => this.suppression!.getQuietHoursControl(),
        (enabled, source) => this.setQuietHoursEnabled(enabled, source),
      );
    void registerControlMetadata(this.app).catch((error: unknown) =>
      this.reportAsyncError(
        "Could not register Alert Center control metadata",
        error,
      ),
    );
    publishSnooze(this.app, this.suppression.getSnooze());
    publishQuietHoursControl(this.app, this.suppression.getQuietHoursControl());
    this.scheduleNextWake();
    this.scheduleNextActivation();

    const handler = (delta: unknown): void => {
      if (generation !== this.runtimeGeneration || this.stopping) return;
      const navigationState = extractNavigationState(delta);
      if (navigationState) this.updateNavigationState(navigationState);
      const entries = [
        ...extractNotificationEntries(delta),
        ...(coreAlertsApi(this.app)
          ? extractCoreAlertEntries(delta, this.app.selfContext)
          : []),
      ];
      this.enqueueNotifications(entries);
    };
    const subscriptions = [
      { path: "notifications.*" as Path, policy: "instant" as const },
      ...(coreAlertsApi(this.app)
        ? [{ path: "alerts.*" as Path, policy: "instant" as const }]
        : []),
      ...(options.snooze?.onlyWhenAnchoredOrMoored
        ? [{ path: "navigation.state" as Path, policy: "instant" as const }]
        : []),
    ];
    const unsubscribes: Array<() => void> = [];
    this.app.subscriptionmanager.subscribe(
      {
        context: "vessels.self" as Context,
        sourcePolicy: "preferred",
        subscribe: [
          { path: INTERNET_STATE_PATH as Path, policy: "instant" as const },
        ],
      },
      unsubscribes,
      (error: unknown) =>
        this.reportAsyncError("Internet-state subscription failed", error),
      (delta: unknown) => {
        if (generation !== this.runtimeGeneration || this.stopping) return;
        const observation = extractInternetState(delta);
        if (observation) this.internet?.observe(observation);
      },
    );
    this.app.subscriptionmanager.subscribe(
      {
        context: "vessels.self" as Context,
        sourcePolicy: "all",
        subscribe: subscriptions,
      },
      unsubscribes,
      (error: unknown) => {
        this.legacySnapshotNeeded = true;
        this.reportAsyncError("Notification subscription failed", error);
        if (!this.reconcilingStartup) this.scheduleIngestionDrain();
      },
      handler,
    );
    // The notification subscription does not see sensor metadata. Observe the
    // normalized metadata stream so zones arriving after startup do not wait
    // for the five-minute fallback scan. Defer until the model is updated and
    // coalesce bursts without scanning on ordinary sensor readings.
    if (serverManagesNotifications(this.app) && this.app.streambundle) {
      unsubscribes.push(
        this.app.streambundle.getBus().onValue((delta) => {
          if (
            generation !== this.runtimeGeneration ||
            this.stopping ||
            !delta.isMeta ||
            delta.context !== this.app.selfContext ||
            !Object.prototype.hasOwnProperty.call(delta.value, "zones") ||
            this.zoneMetadataTimer
          )
            return;
          this.zoneMetadataTimer = setTimeout(() => {
            this.zoneMetadataTimer = undefined;
            if (generation !== this.runtimeGeneration || this.stopping) return;
            try {
              this.seedDefinitions();
              this.emitChange("definitions");
            } catch (error) {
              this.reportAsyncError(
                "Could not refresh zone definitions",
                error,
              );
            }
          }, 1000);
        }),
      );
    }
    this.unsubscribe = () => unsubscribes.forEach((stop) => stop());
    this.coreStartupSnapshot = coreAlertsApi(this.app)
      ?.list()
      .filter(
        (alert) =>
          isCoreAlert(alert) && isSelfAlert(alert, this.app.selfContext),
      )
      .map((alert) => structuredClone(alert));

    // Return control to Signal K before scanning the model. Deltas received
    // after subscribing are queued and applied after the snapshot so an older
    // startup value cannot overwrite a newer update.
    this.startupImmediate = setImmediate(() => {
      this.startupImmediate = undefined;
      void this.reconcileStartup(generation).catch((error: unknown) => {
        if (generation !== this.runtimeGeneration) return;
        this.reconcilingStartup = false;
        this.startupSeenSourceKeys = undefined;
        const completedAt = new Date();
        this.reconciliationState = {
          state: "failed",
          startedAt: this.reconciliationState.startedAt,
          completedAt,
          durationMs: this.reconciliationState.startedAt
            ? completedAt.getTime() -
              this.reconciliationState.startedAt.getTime()
            : undefined,
          queuedEntries: this.ingestionQueue.stats().received,
          error: error instanceof Error ? error.message : String(error),
        };
        this.reportAsyncError(
          "Could not reconcile current notifications",
          error,
        );
        // The subscription remains live. The bounded ingestion worker drains
        // entries retained while snapshot reconciliation was running.
        this.scheduleIngestionDrain();
      });
    });
    this.zoneRefreshTimer = setInterval(
      () => {
        this.seedDefinitions();
        this.checkMissingNotifications = true;
        if (!this.reconcilingStartup) this.scheduleIngestionDrain();
        this.emitChange("definitions");
      },
      (options.discovery?.zoneRefreshSeconds ?? 300) * 1000,
    );
    if (options.retention?.enabled)
      this.retentionTimer = setInterval(
        () => {
          try {
            this.runRetention();
          } catch (error) {
            this.reportAsyncError("Retention cleanup failed", error);
          }
        },
        Math.min(
          MAX_TIMER_DELAY,
          (options.retention.intervalHours ?? 24) * 3_600_000,
        ),
      );
    this.app.setPluginStatus(this.statusMessage());
    this.publishServiceHealthNotifications();
    this.debug("Started and subscribed to Signal K notifications");
  }

  registerWithRouter(router: PluginRouter): void {
    const compatible = router as unknown as RouterLike;
    const repository = this.repository();
    const canChangeOccurrence: OccurrenceWriteAuthorization = (request, id) => {
      const occurrence = this.getOccurrence(id);
      // Core occurrences use their canonical alerts.* path; legacy ones use
      // notifications.*. Never substitute a request-supplied path or core ID.
      if (!occurrence) return undefined;
      if (!mayWritePath(this.app, request, occurrence.path)) return false;
      // The legacy Notifications API checks the collection, not the individual
      // path. Its in-process methods have no request to authorize, so enforce
      // that same guard here as well as our existing per-occurrence ACL.
      return occurrence.notificationId && !occurrence.coreAlert
        ? mayWritePath(this.app, request, "notifications")
        : true;
    };
    registerRoutes(
      compatible,
      () => this.database,
      () => this.status(),
      () => this.runScheduler(),
      () =>
        this.database
          ? this.visibleDefinitions().map((item) => this.definitionView(item))
          : [],
      async (id) => {
        const result = await repository.acknowledgeOccurrence(id);
        return Boolean(result && result !== "inactive");
      },
      async (id) => {
        const result = await repository.silenceOccurrence(id);
        return Boolean(result && result !== "inactive");
      },
      canChangeOccurrence,
      () => this.summary(),
    );
    registerAlertCenterRoutes(compatible, {
      defaultPolicy: () => this.policies().defaultPolicy(),
      canChangeOccurrence,
      repository: () => (this.database ? repository : undefined),
      snooze: () => this.suppression?.getSnooze(),
      setSnooze: (seconds) => {
        this.setSnooze(seconds);
        return this.suppression!.getSnooze();
      },
      listNotifiers: () =>
        (this.config.notifiers ?? [])
          .filter((notifier) => notifier.enabled !== false)
          .map((notifier) => ({
            id: notifier.name,
            name: notifier.name,
            type: notifier.type,
            enabled: true,
            requiresInternet: notifier.type !== "wyoming",
            quietHours: this.effectiveQuietWindow(notifier),
            minimumSeverity: notifier.minSeverity ?? "normal",
            repeatIntervalSeconds: notifier.repeatIntervalSeconds ?? 0,
          })),
      testNotifier: (id, operation) => this.testNotifier(id, operation),
      subscribeChanges: (listener) => this.subscribeChanges(listener),
    });
  }

  private async testNotifier(
    id: string,
    operation: NotificationTestOperation,
  ): Promise<
    | NotificationTestResult
    | "not_found"
    | "disabled"
    | "in_progress"
    | "unsupported"
    | "snoozed"
  > {
    const notifier = (this.config.notifiers ?? []).find(
      (candidate) => candidate.name === id,
    );
    if (!notifier) return "not_found";
    if (notifier.enabled === false) return "disabled";
    if (operation === "resolve" && notifier.type !== "pagerduty")
      return "unsupported";
    if (this.suppressionReason(undefined, id)) return "snoozed";
    if (this.notifierTests.has(id)) return "in_progress";
    this.notifierTests.add(id);
    const startedAt = Date.now();
    try {
      const timeoutMs = Math.min(
        30_000,
        Math.max(
          1_000,
          (this.config.delivery?.requestTimeoutSeconds ?? 15) * 1_000,
        ),
      );
      const result =
        notifier.type === "wyoming"
          ? await this.testWyomingService(notifier, timeoutMs)
          : await testNotificationService(notifier, {
              timeoutMs,
              operation,
            });
      this.debug(
        `Manual service test: service=${notifier.name}, type=${notifier.type}, operation=${operation}, outcome=${result.category}, durationMs=${result.durationMs}`,
      );
      return result;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      this.app.error(
        `[alert-center] Manual service test failed: service=${notifier.name}, type=${notifier.type}, outcome=internal, durationMs=${durationMs}`,
      );
      throw error;
    } finally {
      this.notifierTests.delete(id);
    }
  }

  private async testWyomingService(
    notifier: Extract<NotifierConfig, { type: "wyoming" }>,
    timeoutMs: number,
  ): Promise<NotificationTestResult> {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
    const transport = new WyomingTransport({
      api: () => this.wyomingApi,
      canAnnounce: () => !this.suppressionReason(undefined, notifier.name),
      onAccepted: (snapshot) => {
        this.manualAnnouncements.set(snapshot.id, notifier.name);
        this.cancelAnnouncement(snapshot, undefined, notifier.name);
      },
      targets: notifier.targets,
      voice: notifier.voice,
      urgentAt: notifier.urgentAt,
      sounds: notifier.sounds,
    });
    try {
      const result = await transport.announce(
        "Test announcement from Signal K Alert Center.",
        "normal",
        controller.signal,
      );
      return {
        status: result.kind === "success" ? "success" : "error",
        category: result.kind === "success" ? "success" : "transport",
        message:
          result.kind === "success"
            ? "signalk-wyoming queued the spoken test announcement."
            : result.message,
        ...(result.kind === "success" ? {} : { technicalDetail: result.code }),
        durationMs: Date.now() - startedAt,
        operation: "send",
        service: { id: notifier.name, type: notifier.type },
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async stop(): Promise<void> {
    this.debug("Stopping");
    this.stopping = true;
    this.runtimeGeneration += 1;
    this.stopCount += 1;
    this.reconcilingStartup = false;
    this.ingestionQueue.clear();
    this.normalSources.clear();
    this.clearedDefinitions.clear();
    this.checkMissingNotifications = false;
    this.legacySnapshotNeeded = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearServiceHealthNotifications();
    this.wyomingUnsubscribe?.();
    this.wyomingUnsubscribe = undefined;
    this.wyomingAnnouncementUnsubscribe?.();
    this.wyomingAnnouncementUnsubscribe = undefined;
    this.wyomingApi = undefined;
    if (this.startupImmediate) clearImmediate(this.startupImmediate);
    if (this.ingestionImmediate) clearImmediate(this.ingestionImmediate);
    if (this.deliveryImmediate) clearImmediate(this.deliveryImmediate);
    this.startupImmediate = undefined;
    this.ingestionImmediate = undefined;
    this.deliveryImmediate = undefined;
    this.deliveryRerunRequested = false;
    if (this.suppressionTimer) clearTimeout(this.suppressionTimer);
    if (this.startupGraceTimer) clearTimeout(this.startupGraceTimer);
    this.startupGraceTimer = undefined;
    this.startupSeenSourceKeys = undefined;
    if (this.activationTimer) clearTimeout(this.activationTimer);
    if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
    if (this.zoneRefreshTimer) clearInterval(this.zoneRefreshTimer);
    if (this.zoneMetadataTimer) clearTimeout(this.zoneMetadataTimer);
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    await this.scheduler?.stop();
    await this.deliveryRun;
    this.internet?.stop();
    this.connectivity?.stop();
    this.database?.close();
    this.database = undefined;
    this.suppression = undefined;
    this.navigationState = undefined;
    this.lastSnoozeEffectiveness = undefined;
    this.manualAnnouncements.clear();
    this.quietHoursClock.clear();
    this.changeListeners.clear();
    this.scheduler = undefined;
    this.deliveryRun = undefined;
    this.connectivity = undefined;
    this.internet = undefined;
    this.policy = undefined;
    this.transports.clear();
    this.serviceHealthFingerprints.clear();
    this.activationTimer = undefined;
    this.deliveryTimer = undefined;
    this.zoneRefreshTimer = undefined;
    this.zoneMetadataTimer = undefined;
    this.retentionTimer = undefined;
    this.debug("Stopped");
  }
}
