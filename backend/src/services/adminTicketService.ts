import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { authenticator } from 'otplib';
import securityConfigService from './securityConfigService.js';

const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const TICKET_TTL_MS = 5 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;

export const LOCKED_MESSAGE = 'محاولات تحقق كثيرة، يرجى الانتظار 15 دقيقة ثم المحاولة.';

export function isLoopback(ip: string | undefined): boolean {
  return LOOPBACK_ADDRESSES.includes(ip || '');
}

interface Ticket {
  expiresAt: number;
  client: string;
}

/**
 * The app has no user accounts, so a TOTP code proves possession of this machine's single per-install
 * secret, not the identity of a person. Tickets are in-memory and survive neither restart nor reuse.
 */
export class AdminTicketService {
  private readonly tickets = new Map<string, Ticket>();

  issue(client: string): string {
    this.sweep();
    const token = crypto.randomBytes(32).toString('hex');
    this.tickets.set(token, { expiresAt: Date.now() + TICKET_TTL_MS, client });
    return token;
  }

  consume(token: string, client: string): boolean {
    const entry = this.tickets.get(token);
    if (!entry) return false;
    this.tickets.delete(token);
    if (entry.expiresAt < Date.now()) return false;
    return entry.client === client;
  }

  revokeAll(): void {
    this.tickets.clear();
  }

  size(): number {
    return this.tickets.size;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [token, entry] of this.tickets) {
      if (entry.expiresAt < now) this.tickets.delete(token);
    }
  }
}

export const adminTickets = new AdminTicketService();

interface AttemptState {
  failures: number;
  firstFailureAt: number;
}

/**
 * Counts failed credential checks per client so a 6-digit TOTP cannot be guessed at speed.
 * Deliberately does not count authorized calls: a request-per-minute style limiter would lock the
 * operator out mid-task (save, test, send) even though every one of those entries was legitimate.
 */
export class CredentialAttemptLedger {
  private readonly states = new Map<string, AttemptState>();

  constructor(
    private readonly max: number = MAX_FAILED_ATTEMPTS,
    private readonly windowMs: number = ATTEMPT_WINDOW_MS,
  ) {}

  locked(client: string, now = Date.now()): boolean {
    return this.retryAfterMs(client, now) > 0;
  }

  retryAfterMs(client: string, now = Date.now()): number {
    const state = this.states.get(client);
    if (!state) return 0;
    const remaining = state.firstFailureAt + this.windowMs - now;
    if (remaining <= 0) {
      this.states.delete(client);
      return 0;
    }
    return state.failures >= this.max ? remaining : 0;
  }

  recordFailure(client: string, now = Date.now()): void {
    const state = this.states.get(client);
    if (!state || now - state.firstFailureAt > this.windowMs) {
      this.states.set(client, { failures: 1, firstFailureAt: now });
      return;
    }
    state.failures += 1;
  }

  recordSuccess(client: string): void {
    this.states.delete(client);
  }

  failures(client: string): number {
    return this.states.get(client)?.failures ?? 0;
  }
}

export const credentialAttempts = new CredentialAttemptLedger();

export interface AuthorizationResult {
  ok: boolean;
  status: number;
  error?: string;
  ticket?: string;
  retryAfterMs?: number;
}

export interface AuthorizeOptions {
  /** The DB reset historically accepted a code from any client; email writes may not. */
  requireLoopback?: boolean;
  ledger?: CredentialAttemptLedger;
  now?: number;
}

export function authorizeRequest(req: Request, options: AuthorizeOptions = {}): AuthorizationResult {
  const { code, ticket } = (req.body || {}) as { code?: string; ticket?: string };
  const client = req.ip || '';
  const loopbackOnly = options.requireLoopback !== false;
  const ledger = options.ledger ?? credentialAttempts;
  const now = options.now ?? Date.now();

  if (loopbackOnly && !isLoopback(client)) {
    return { ok: false, status: 403, error: 'هذا الإجراء متاح من الجهاز المحلي فقط' };
  }

  const lockedFor = ledger.retryAfterMs(client, now);
  if (lockedFor > 0) {
    return { ok: false, status: 429, error: LOCKED_MESSAGE, retryAfterMs: lockedFor };
  }

  if (typeof code === 'string' && /^\d{6}$/.test(code)) {
    const secret = securityConfigService.getConfig().mfaSecret;
    if (authenticator.check(code, secret)) {
      ledger.recordSuccess(client);
      return { ok: true, status: 200, ticket: adminTickets.issue(client) };
    }
    ledger.recordFailure(client, now);
    return {
      ok: false,
      status: 401,
      error: 'كود الأمان غير صحيح. يرجى التأكد من ضبط وقت وتاريخ الجهاز والموبايل بشكل دقيق وحاول مجدداً.',
      retryAfterMs: ledger.retryAfterMs(client, now),
    };
  }

  if (typeof ticket === 'string' && ticket.length > 0) {
    if (adminTickets.consume(ticket, client)) {
      ledger.recordSuccess(client);
      return { ok: true, status: 200 };
    }
    ledger.recordFailure(client, now);
    return {
      ok: false,
      status: 401,
      error: 'انتهت صلاحية التحقق، يرجى إدخال رمز الأمان مرة أخرى',
      retryAfterMs: ledger.retryAfterMs(client, now),
    };
  }

  ledger.recordFailure(client, now);
  return {
    ok: false,
    status: 401,
    error: 'مطلوب رمز الأمان لهذا الإجراء',
    retryAfterMs: ledger.retryAfterMs(client, now),
  };
}

/**
 * A TOTP code authorizes exactly one privileged call and returns a fresh ticket; a ticket authorizes
 * exactly one follow-up call. Every action therefore needs its own credential.
 */
export function requireAuthorization(options: AuthorizeOptions = {}) {
  return function authorizeMiddleware(req: Request, res: Response, next: NextFunction): void {
    const result = authorizeRequest(req, options);
    if (!result.ok) {
      if (result.status === 429 && result.retryAfterMs) {
        res.set('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
      }
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.locals.adminTicket = result.ticket;
    next();
  };
}
