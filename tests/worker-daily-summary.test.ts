import { describe, expect, it } from 'vitest';
import {
  getDailyDueWindow,
} from '../workers/reminder-cron/src/index';

describe('getDailyDueWindow', () => {
  const zone = 'America/Los_Angeles';

  it('does not send before the configured time', () => {
    expect(
      getDailyDueWindow(
        Date.parse('2026-12-02T16:59:00Z'),
        '09:00',
        zone
      )
    ).toBeNull();
  });

  it('opens the delivery window at 9 AM', () => {
    expect(
      getDailyDueWindow(
        Date.parse('2026-12-02T17:00:00Z'),
        '09:00',
        zone
      )
    ).toEqual({
      date: '2026-12-02',
      expiresAtMs: Date.parse(
        '2026-12-02T18:00:00Z'
      ),
    });
  });

  it('allows retries within one hour', () => {
    expect(
      getDailyDueWindow(
        Date.parse('2026-12-02T17:59:00Z'),
        '09:00',
        zone
      )
    ).not.toBeNull();
  });

  it('expires exactly one hour later', () => {
    expect(
      getDailyDueWindow(
        Date.parse('2026-12-02T18:00:00Z'),
        '09:00',
        zone
      )
    ).toBeNull();
  });

  it('handles daylight saving time', () => {
    expect(
      getDailyDueWindow(
        Date.parse('2027-07-01T16:00:00Z'),
        '09:00',
        zone
      )
    ).toEqual({
      date: '2027-07-01',
      expiresAtMs: Date.parse(
        '2027-07-01T17:00:00Z'
      ),
    });
  });

  it('supports user-configured notification times', () => {
    expect(
      getDailyDueWindow(
        Date.parse('2026-12-02T20:30:00Z'),
        '12:30',
        zone
      )
    ).not.toBeNull();
  });

  it('rejects an invalid notification time', () => {
    expect(
      getDailyDueWindow(
        Date.now(),
        '25:00',
        zone
      )
    ).toBeNull();
  });
});