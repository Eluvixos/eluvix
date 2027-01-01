/**
 * Operator calendar-sync configuration from the environment.
 *
 * The secretary `calendar_sync` tool has always accepted a
 * `calendarConfig` (ICS feeds + CalDAV), but no caller in the brain
 * ever supplied one, so external sync was unreachable in production
 * (personas stub follow-up). This loader is the missing wiring: it
 * builds that config from operator env vars and is fail-closed —
 * sync stays disabled until a feed URL / CalDAV collection is set,
 * and outbound CalDAV writes stay off unless explicitly enabled.
 *
 * Secrets are never copied into the returned config as literals:
 * credential fields are returned as `env:` SecretRefs, which
 * caldav-sync resolves via `resolveUpstreamSecret` at fetch time.
 * Feed URLs may themselves be SecretRefs (`env:ELUVIX_ICS_FEED_1`)
 * so subscription tokens stay out of process listings/config dumps.
 *
 * Env contract:
 * - ELUVIX_CALENDAR_ICS_FEEDS: JSON array of {id?,url,enabled?,
 *   allowLanHttp?} OR comma/newline-separated URLs/SecretRefs.
 * - ELUVIX_CALDAV_URL: collection URL or SecretRef.
 * - ELUVIX_CALDAV_USERNAME / ELUVIX_CALDAV_PASSWORD /
 *   ELUVIX_CALDAV_BEARER_TOKEN: presence enables that auth mode;
 *   values are referenced, not embedded.
 * - ELUVIX_CALDAV_WRITE_ENABLED=1: allow outbound PUT/DELETE.
 * - ELUVIX_CALDAV_AUTO_PUSH=1: push local changes (needs write).
 * - ELUVIX_CALDAV_ALLOW_LAN_HTTP=1: plain http to RFC1918/Tailscale.
 * - ELUVIX_CALENDAR_TIMEZONE: IANA zone for day boundaries.
 * - ELUVIX_CALENDAR_SYNC_ON_TICK=1: pull-sync during /api/v1/tick.
 */
import type { CalDavSyncConfig, CalendarConfig, IcsFeedConfig } from './secretary-types.js';

export interface LoadedCalendarConfig {
  config: CalendarConfig & { syncOnTick: boolean };
  /** True when at least one ICS feed or CalDAV is configured. */
  configured: boolean;
  /** Non-secret operator-facing problems (bad JSON, half-config). */
  problems: string[];
}

type EnvLike = Record<string, string | undefined>;

const truthy = (v: string | undefined): boolean =>
  ['1', 'true', 'yes', 'on'].includes((v || '').trim().toLowerCase());

function parseIcsFeeds(raw: string | undefined, problems: string[]): IcsFeedConfig[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) {
        problems.push('ELUVIX_CALENDAR_ICS_FEEDS JSON must be an array.');
        return [];
      }
      const feeds: IcsFeedConfig[] = [];
      parsed.forEach((entry, i) => {
        const e = entry as Record<string, unknown> | null;
        const url = typeof e?.url === 'string' ? e.url.trim() : '';
        if (!url) {
          problems.push(`ELUVIX_CALENDAR_ICS_FEEDS[${i}] has no url; skipped.`);
          return;
        }
        feeds.push({
          id: typeof e?.id === 'string' && e.id.trim() ? e.id.trim() : `ics-${i + 1}`,
          ...(typeof e?.name === 'string' && e.name.trim() ? { name: e.name.trim() } : {}),
          url,
          ...(e?.enabled === false ? { enabled: false } : {}),
          ...(e?.allowLanHttp === true ? { allowLanHttp: true } : {}),
        });
      });
      return feeds;
    } catch {
      problems.push('ELUVIX_CALENDAR_ICS_FEEDS is not valid JSON; no ICS feeds loaded.');
      return [];
    }
  }
  return trimmed
    .split(/[\n,]+/)
    .map((u) => u.trim())
    .filter(Boolean)
    .map((url, i) => ({ id: `ics-${i + 1}`, url }));
}

export function loadCalendarConfigFromEnv(env: EnvLike = process.env): LoadedCalendarConfig {
  const problems: string[] = [];
  const icsFeeds = parseIcsFeeds(env.ELUVIX_CALENDAR_ICS_FEEDS, problems);

  let caldav: CalDavSyncConfig | undefined;
  const collectionUrl = (env.ELUVIX_CALDAV_URL || '').trim();
  if (collectionUrl) {
    const writeEnabled = truthy(env.ELUVIX_CALDAV_WRITE_ENABLED);
    const autoPush = truthy(env.ELUVIX_CALDAV_AUTO_PUSH);
    if (autoPush && !writeEnabled) {
      problems.push(
        'ELUVIX_CALDAV_AUTO_PUSH is set but ELUVIX_CALDAV_WRITE_ENABLED is not; auto-push stays off.'
      );
    }
    caldav = {
      enabled: true,
      collectionUrl,
      // Reference, never embed: caldav-sync resolves env: SecretRefs.
      ...(env.ELUVIX_CALDAV_USERNAME?.trim()
        ? { username: 'env:ELUVIX_CALDAV_USERNAME' }
        : {}),
      ...(env.ELUVIX_CALDAV_PASSWORD?.trim()
        ? { password: 'env:ELUVIX_CALDAV_PASSWORD' }
        : {}),
      ...(env.ELUVIX_CALDAV_BEARER_TOKEN?.trim()
        ? { bearerToken: 'env:ELUVIX_CALDAV_BEARER_TOKEN' }
        : {}),
      writeEnabled,
      autoPush: autoPush && writeEnabled,
      ...(truthy(env.ELUVIX_CALDAV_ALLOW_LAN_HTTP) ? { allowLanHttp: true } : {}),
    };
    if (!caldav.bearerToken && !(caldav.username && caldav.password)) {
      problems.push(
        'ELUVIX_CALDAV_URL is set without ELUVIX_CALDAV_BEARER_TOKEN or ' +
          'ELUVIX_CALDAV_USERNAME+ELUVIX_CALDAV_PASSWORD; sync will be unauthenticated.'
      );
    }
  } else if (
    env.ELUVIX_CALDAV_USERNAME?.trim() ||
    env.ELUVIX_CALDAV_PASSWORD?.trim() ||
    env.ELUVIX_CALDAV_BEARER_TOKEN?.trim()
  ) {
    problems.push('CalDAV credentials are set but ELUVIX_CALDAV_URL is not; CalDAV stays disabled.');
  }

  const timezone = (env.ELUVIX_CALENDAR_TIMEZONE || '').trim() || undefined;
  const configured = icsFeeds.length > 0 || Boolean(caldav?.enabled);
  return {
    config: {
      ...(timezone ? { timezone } : {}),
      ...(icsFeeds.length ? { icsFeeds } : {}),
      ...(caldav ? { caldav } : {}),
      syncOnTick: truthy(env.ELUVIX_CALENDAR_SYNC_ON_TICK),
    },
    configured,
    problems,
  };
}

/** Shape consumed by SecretaryToolContext.calendarConfig. */
export function secretaryCalendarConfigFromEnv(
  env: EnvLike = process.env
): { icsFeeds?: IcsFeedConfig[]; caldav?: CalDavSyncConfig } {
  const { config } = loadCalendarConfigFromEnv(env);
  return {
    ...(config.icsFeeds ? { icsFeeds: config.icsFeeds } : {}),
    ...(config.caldav ? { caldav: config.caldav } : {}),
  };
}
