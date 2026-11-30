import type { EmailConfig, EmailSlotRecord } from './securityConfigService.js';

export const FIRE_HOUR = 9;
export const FIRE_MINUTE = 0;
export const MAX_ATTEMPTS_PER_SLOT = 3;
export const SCHEDULE_TIME_ZONE = 'Africa/Cairo';

export interface Civil {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export interface SlotInstant {
  slotKey: string;
  day: number;
}

let cairoFormatter: Intl.DateTimeFormat | null | undefined;

function scheduleFormatter(): Intl.DateTimeFormat | null {
  if (cairoFormatter !== undefined) return cairoFormatter;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: SCHEDULE_TIME_ZONE,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatter.formatToParts(new Date());
    cairoFormatter = formatter;
  } catch {
    // A runtime without the zone database cannot resolve Africa/Cairo; the host clock is the fallback.
    cairoFormatter = null;
  }
  return cairoFormatter;
}

/** Effective label for logs and the settings screen. */
export function scheduleTimeZone(): string {
  return scheduleFormatter() ? SCHEDULE_TIME_ZONE : 'device';
}

/**
 * A wrong Windows time-zone setting shifts every device-local hour, so the deadline is evaluated on
 * the Cairo wall clock instead. Hour 24 appears in some ICU builds for midnight.
 */
export function civilNow(date: Date): Civil {
  const formatter = scheduleFormatter();
  if (!formatter) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    };
  }
  const parts = formatter.formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value || '0');
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour') % 24,
    minute: value('minute'),
  };
}

export function slotKeyOf(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function slotDayKey(now: Date): string {
  const civil = civilNow(now);
  return slotKeyOf(civil.year, civil.month, civil.day);
}

function fireTimeReached(civil: Civil): boolean {
  return civil.hour > FIRE_HOUR || (civil.hour === FIRE_HOUR && civil.minute >= FIRE_MINUTE);
}

/**
 * Slot days are calendar days of the month; 1-28 keeps every month valid without clamping.
 */
export function validateSlotDays(days: number[]): number[] | null {
  if (!Array.isArray(days) || days.length === 0) return null;
  const clean: number[] = [];
  for (const day of days) {
    if (!Number.isInteger(day) || day < 1 || day > 28) return null;
    if (clean.includes(day)) return null;
    clean.push(day);
  }
  return clean.sort((a, b) => a - b);
}

export function slotSettled(record: EmailSlotRecord | undefined): boolean {
  if (!record) return false;
  return record.status === 'sent' || record.status === 'skipped' || record.attempts >= MAX_ATTEMPTS_PER_SLOT;
}

function currentMonthSlots(config: EmailConfig, civil: Civil): SlotInstant[] {
  return (validateSlotDays(config.slotDays) || [])
    .filter((day) => day <= 28)
    .map((day) => ({ slotKey: slotKeyOf(civil.year, civil.month, day), day }))
    .sort((a, b) => a.day - b.day);
}

/**
 * A slot is deliverable only on its own calendar day, once the fire time has passed. Delivering an
 * old deadline later would show a live debt snapshot under a date the operator never chose, so a day
 * the program spent closed is recorded as missed and never sent late.
 */
export function todaysSlot(config: EmailConfig, history: EmailSlotRecord[], now: Date): SlotInstant | null {
  const civil = civilNow(now);
  if (!fireTimeReached(civil)) return null;

  const recorded = new Map(history.map((record) => [record.slotKey, record]));
  const slot = currentMonthSlots(config, civil).find((entry) => entry.day === civil.day) || null;
  if (!slot || slotSettled(recorded.get(slot.slotKey))) return null;
  return slot;
}

/**
 * Days of the current month that passed with no record at all. The set is bounded by the number of
 * slot days and never revisits an earlier month, so it cannot churn the history ring.
 */
export function missedSlots(config: EmailConfig, history: EmailSlotRecord[], now: Date): SlotInstant[] {
  const civil = civilNow(now);
  const recorded = new Map(history.map((record) => [record.slotKey, record]));
  return currentMonthSlots(config, civil).filter((slot) => {
    // Today is todaysSlot()'s decision, never a missed one, otherwise the skip would block its own send.
    if (slot.day >= civil.day) return false;
    return !recorded.has(slot.slotKey);
  });
}

/**
 * Guards against a second scheduled send on the same calendar day (manual sends are exempt because
 * they are recorded with a non-slot key). Both sides compare as the schedule's own wall clock.
 */
export function alreadySentToday(history: EmailSlotRecord[], now: Date): boolean {
  const target = slotDayKey(now);
  return history.some((record) => record.status === 'sent' && slotDayKey(new Date(record.sentAt)) === target);
}

export function pushSlotRecord(history: EmailSlotRecord[], record: EmailSlotRecord, limit = 24): EmailSlotRecord[] {
  const next = history.filter((entry) => entry.slotKey !== record.slotKey);
  next.push(record);
  next.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  return next.slice(-limit);
}
