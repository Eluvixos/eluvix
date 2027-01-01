import { describe, expect, it } from 'vitest';
import {
  loadCalendarConfigFromEnv,
  secretaryCalendarConfigFromEnv,
} from '../calendar-config.js';

describe('loadCalendarConfigFromEnv (calendar/approvals wiring)', () => {
  it('is unconfigured and fail-closed with no env', () => {
    const loaded = loadCalendarConfigFromEnv({});
    expect(loaded.configured).toBe(false);
    expect(loaded.config.icsFeeds).toBeUndefined();
    expect(loaded.config.caldav).toBeUndefined();
    expect(loaded.config.syncOnTick).toBe(false);
    expect(loaded.problems).toEqual([]);
  });

  it('parses comma-separated ICS feeds and SecretRefs verbatim', () => {
    const loaded = loadCalendarConfigFromEnv({
      ELUVIX_CALENDAR_ICS_FEEDS: 'https://example.com/a.ics, env:ELUVIX_ICS_FEED_2',
    });
    expect(loaded.configured).toBe(true);
    expect(loaded.config.icsFeeds).toEqual([
      { id: 'ics-1', url: 'https://example.com/a.ics' },
      { id: 'ics-2', url: 'env:ELUVIX_ICS_FEED_2' },
    ]);
  });

  it('parses JSON ICS feeds, skipping entries without a url', () => {
    const loaded = loadCalendarConfigFromEnv({
      ELUVIX_CALENDAR_ICS_FEEDS: JSON.stringify([
        { id: 'work', url: 'env:WORK_ICS', allowLanHttp: true },
        { id: 'broken' },
      ]),
    });
    expect(loaded.config.icsFeeds).toEqual([
      { id: 'work', url: 'env:WORK_ICS', allowLanHttp: true },
    ]);
    expect(loaded.problems.join(' ')).toMatch(/no url/);
  });

  it('reports invalid JSON instead of throwing', () => {
    const loaded = loadCalendarConfigFromEnv({ ELUVIX_CALENDAR_ICS_FEEDS: '[nope' });
    expect(loaded.configured).toBe(false);
    expect(loaded.problems.join(' ')).toMatch(/not valid JSON/);
  });

  it('enables CalDAV read-only by default and references secrets, never embeds them', () => {
    const loaded = loadCalendarConfigFromEnv({
      ELUVIX_CALDAV_URL: 'https://cloud.example.com/dav/calendars/me/personal/',
      ELUVIX_CALDAV_USERNAME: 'me',
      ELUVIX_CALDAV_PASSWORD: 'super-secret-value',
    });
    expect(loaded.configured).toBe(true);
    expect(loaded.config.caldav?.enabled).toBe(true);
    expect(loaded.config.caldav?.writeEnabled).toBe(false);
    expect(loaded.config.caldav?.autoPush).toBe(false);
    expect(loaded.config.caldav?.username).toBe('env:ELUVIX_CALDAV_USERNAME');
    expect(loaded.config.caldav?.password).toBe('env:ELUVIX_CALDAV_PASSWORD');
    expect(JSON.stringify(loaded)).not.toContain('super-secret-value');
  });

  it('auto-push requires explicit write enable', () => {
    const loaded = loadCalendarConfigFromEnv({
      ELUVIX_CALDAV_URL: 'https://cloud.example.com/dav/',
      ELUVIX_CALDAV_BEARER_TOKEN: 'tok',
      ELUVIX_CALDAV_AUTO_PUSH: '1',
    });
    expect(loaded.config.caldav?.autoPush).toBe(false);
    expect(loaded.problems.join(' ')).toMatch(/AUTO_PUSH/);

    const writable = loadCalendarConfigFromEnv({
      ELUVIX_CALDAV_URL: 'https://cloud.example.com/dav/',
      ELUVIX_CALDAV_BEARER_TOKEN: 'tok',
      ELUVIX_CALDAV_AUTO_PUSH: '1',
      ELUVIX_CALDAV_WRITE_ENABLED: 'true',
      ELUVIX_CALENDAR_SYNC_ON_TICK: '1',
    });
    expect(writable.config.caldav?.writeEnabled).toBe(true);
    expect(writable.config.caldav?.autoPush).toBe(true);
    expect(writable.config.syncOnTick).toBe(true);
  });

  it('credentials without a URL stay disabled with a named problem', () => {
    const loaded = loadCalendarConfigFromEnv({ ELUVIX_CALDAV_PASSWORD: 'x' });
    expect(loaded.configured).toBe(false);
    expect(loaded.problems.join(' ')).toMatch(/ELUVIX_CALDAV_URL is not/);
  });

  it('secretaryCalendarConfigFromEnv returns only the tool-context shape', () => {
    expect(secretaryCalendarConfigFromEnv({})).toEqual({});
    const cfg = secretaryCalendarConfigFromEnv({
      ELUVIX_CALENDAR_ICS_FEEDS: 'https://example.com/a.ics',
    });
    expect(cfg.icsFeeds).toHaveLength(1);
    expect(cfg.caldav).toBeUndefined();
  });
});
