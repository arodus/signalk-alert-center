import { ServerAPI } from "@signalk/server-api";
import { selectZone } from "../../public/units";
import { normalizeNotification } from "../alerts/normalize";
import { MessageSample } from "../alerts/types";
import { SignalKNotificationInput } from "./notifications";

export function captureMessageSample(
  app: ServerAPI,
  entry: SignalKNotificationInput,
): MessageSample | undefined {
  // Core alerts can represent arbitrary conditions, including multiple paths.
  if (entry.kind === "core" || !entry.path.startsWith("notifications."))
    return undefined;
  const { message, state, severity } = normalizeNotification(
    entry.path,
    entry.value,
  );
  if (state !== "active") return undefined;
  const path = entry.path.replace(/^notifications\./, "");
  try {
    const node = app.getSelfPath(path) as
      | {
          value?: unknown;
          meta?: Record<string, unknown>;
          state?: { timedOut?: boolean };
        }
      | undefined;
    if (
      node?.state?.timedOut ||
      typeof node?.value !== "number" ||
      !Number.isFinite(node.value)
    )
      return undefined;
    const metadata: Record<string, unknown> = {
      ...app.getMetadata?.(`vessels.self.${path}`),
      ...node.meta,
    };
    const zone = selectZone(metadata.zones, node.value, severity);
    if (!zone) return undefined;
    return {
      message: message ?? "",
      capturedAt: new Date().toISOString(),
      value: node.value,
      units: typeof metadata.units === "string" ? metadata.units : undefined,
      condition: {
        path,
        state: zone.state,
        // Other publishers may supply their own text on the same notification path.
        ...(entry.source === "self.notificationhandler"
          ? {
              messageType: zone.message
                ? ("custom" as const)
                : ("default" as const),
            }
          : {}),
        lower: zone.lower,
        upper: zone.upper,
      },
    };
  } catch {
    // Missing metadata must not prevent durable ingestion.
    return undefined;
  }
}
