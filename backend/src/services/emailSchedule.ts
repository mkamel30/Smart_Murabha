import type { EmailConfig, EmailSlotRecord } from './securityConfigService.js';

export const FIRE_HOUR = 9;
export const FIRE_MINUTE = 0;
export const MAX_ATTEMPTS_PER_SLOT = 3;

export interface SlotInstant {
  slotKey: string;
  fireAt: Date;
}

export function slotKeyOf(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function slotFireAt(year: number, month: number, day: number): Date {
  const fire = new Date(year, month - 1, day, FIRE_HOUR, FIRE_MINUTE, 0, 0);
  return fire;
}

export function isPastSlot(instant: SlotInstant, now: Date): boolean {
  return instant.fireAt.getTime() <= now.getTime();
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

function dueCandidates(config: EmailConfig, history: EmailSlotRecord[], now: Date): SlotInstant[] {
  const days = validateSlotDays(config.slotDays) || [];
  if (days.length === 0) return [];

  const recorded = new Map(history.map((record) => [record.slotKey, record]));
  const candidates: SlotInstant[] = [];
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  for (const day of days) {
    const slotKey = slotKeyOf(year, month, day);
    const fireAt = slotFireAt(year, month, day);
    if (fireAt.getTime() > now.getTime()) continue;
    if (slotSettled(recorded.get(slotKey))) continue;
    candidates.push({ slotKey, fireAt });
  }

  return candidates.sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
}

/**
 * Only the newest missed slot is worth sending: every report is a live snapshot of the debt, so a
 * machine idle for weeks would otherwise deliver several identical emails within one working session.
 */
export function pendingSlots(config: EmailConfig, history: EmailSlotRecord[], now: Date): SlotInstant[] {
  const candidates = dueCandidates(config, history, now);
  return candidates.length ? [candidates[candidates.length - 1]] : [];
}

/**
 * Older unsettled slots of the current month that the newest one supersedes. Recorded as skipped so
 * the history explains the gap instead of retrying them forever.
 */
export function supersededSlots(config: EmailConfig, history: EmailSlotRecord[], now: Date): SlotInstant[] {
  const candidates = dueCandidates(config, history, now);
  return candidates.slice(0, Math.max(0, candidates.length - 1));
}

/**
 * Unsettled slots from earlier months: reported once as skipped so the history explains the gap
 * instead of silently retrying them forever.
 */
export function staleSlots(config: EmailConfig, history: EmailSlotRecord[], now: Date): SlotInstant[] {
  const days = validateSlotDays(config.slotDays) || [];
  if (days.length === 0) return [];

  const recorded = new Map(history.map((record) => [record.slotKey, record]));
  const stale: SlotInstant[] = [];
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  for (let cursor = new Date(monthStart); cursor > new Date(now.getFullYear() - 1, now.getMonth(), 1); cursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1)) {
    const previousMonth = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
    const year = previousMonth.getFullYear();
    const month = previousMonth.getMonth() + 1;
    for (const day of days) {
      const slotKey = slotKeyOf(year, month, day);
      const fireAt = slotFireAt(year, month, day);
      if (fireAt.getTime() > now.getTime()) continue;
      if (recorded.has(slotKey)) break;
      stale.push({ slotKey, fireAt });
    }
    if (stale.length) break;
  }

  return stale;
}

/**
 * Guards against a second scheduled send on the same calendar day (manual sends are exempt and are
 * recorded with a non-slot key).
 */
export function alreadySentToday(history: EmailSlotRecord[], now: Date): boolean {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return history.some((record) => record.status === 'sent' && record.sentAt.startsWith(day));
}

export function pushSlotRecord(history: EmailSlotRecord[], record: EmailSlotRecord, limit = 24): EmailSlotRecord[] {
  const next = history.filter((entry) => entry.slotKey !== record.slotKey);
  next.push(record);
  next.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  return next.slice(-limit);
}
