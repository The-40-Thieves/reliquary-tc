// The audit row an `auth` CLI command leaves in cache.db's event_log (the audit store). The registry or
// oauth.db write is authoritative and already done when this runs; the audit row must not turn a
// completed revocation into an error, so a failure here is reported on stderr and swallowed.
import { mkdirSync } from "node:fs";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { version as VERSION } from "../../../package.json";
import { type AuditEvent, writeEvent } from "../../audit";
import { openConfiguredDatabase } from "../../db/open";
import { provisionCacheDb } from "../../db/provision";
import type { Database } from "../../db/types";

/** Records an event of the named type, or a whole event the command made itself. */
export async function auditAuthEvent(
  cfg: Pick<ServerConfig, "cacheDir" | "db">,
  type: string | AuditEvent,
  caller: string | null = null,
): Promise<void> {
  const event: AuditEvent =
    typeof type === "string" ? { ts: Date.now(), caller, status: "ok", event_type: type } : type;
  let cache: Database | undefined;
  try {
    mkdirSync(cfg.cacheDir, { recursive: true, mode: 0o700 });
    cache = await openConfiguredDatabase(cfg, "cache.db");
    provisionCacheDb(cache, { version: VERSION });
    writeEvent(cache, event);
  } catch (e) {
    process.stderr.write(
      `auth: ${event.event_type} done, but the audit event was not recorded: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  } finally {
    cache?.close?.();
  }
}
