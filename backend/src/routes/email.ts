import { Router, Request, Response, NextFunction } from 'express';
import securityConfigService, { type EmailConfig } from '../services/securityConfigService.js';
import emailService, { EmailConfigurationError } from '../services/emailService.js';
import { adminTickets, requireAuthorization } from '../services/adminTicketService.js';
import { civilNow, pushSlotRecord, scheduleTimeZone } from '../services/emailSchedule.js';

const router = Router();

// Failed TOTP guesses are budgeted inside authorizeRequest; authorized clicks never consume that budget.

function readIncoming(req: Request): EmailConfig {
  const body = (req.body || {}) as Partial<EmailConfig> & { password?: string; clearPassword?: boolean };
  const current = securityConfigService.getEmailConfig();
  const incoming: EmailConfig = {
    ...current,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
    displayName: body.displayName ?? current.displayName,
    host: body.host ?? current.host,
    port: Number(body.port ?? current.port),
    user: body.user ?? current.user,
    from: body.from ?? current.from,
    to: body.to ?? current.to,
    cc: body.cc ?? current.cc,
    bcc: body.bcc ?? current.bcc,
    slotDays: body.slotDays ?? current.slotDays,
    authType: 'user',
    passwordBlob: current.passwordBlob,
    passwordSetAt: current.passwordSetAt,
    slots: current.slots,
    updatedAt: current.updatedAt,
  };
  return incoming;
}

// Masked by design: no password blob, no MFA secret. LAN clients may read this, not write it.
router.get('/config', (req: Request, res: Response) => {
  try {
    res.json({ config: emailService.mask(securityConfigService.getEmailConfig()) });
  } catch (error) {
    res.status(500).json({ error: 'تعذر قراءة إعدادات البريد.' });
  }
});

router.get('/status', (req: Request, res: Response) => {
  try {
    const config = securityConfigService.getEmailConfig();
    res.json({
      enabled: config.enabled,
      lastSlots: config.slots.slice(-6).reverse(),
      passwordSet: Boolean(config.passwordBlob),
      encryptionAvailable: emailService.mask(config).encryptionAvailable,
      timeZone: scheduleTimeZone(),
    });
  } catch (error) {
    res.status(500).json({ error: 'تعذر قراءة حالة البريد.' });
  }
});

/** Exchanges a fresh TOTP code for a single-use ticket so the next action does not re-prompt. */
router.post('/otp/verify', requireAuthorization(), (req: Request, res: Response) => {
  res.json({ ok: true, ticket: res.locals.adminTicket || null });
});

router.put('/config', requireAuthorization(), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = (req.body || {}) as { password?: string; clearPassword?: boolean };
    let config = emailService.sanitizeIncoming(readIncoming(req));

    if (body.clearPassword) {
      config = { ...config, passwordBlob: null, passwordSetAt: null };
    }
    if (typeof body.password === 'string' && body.password.length > 0) {
      config = await emailService.storePassword(config, body.password);
    }

    const errors = emailService.validate(config);
    if (errors.length) {
      res.status(400).json({ error: errors.join(' '), errors });
      return;
    }

    securityConfigService.saveEmailConfig({ ...config, updatedAt: new Date().toISOString() });
    res.json({
      ok: true,
      config: emailService.mask(securityConfigService.getEmailConfig()),
      ticket: res.locals.adminTicket || null,
      warnings: config.cc.length
        ? ['تنبيه: صناديق "نسخة" تظهر لكل المستلمين، استخدم "نسخة مخفية" للخصوصية.']
        : [],
    });
  } catch (error) {
    if (error instanceof EmailConfigurationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

router.post('/test', requireAuthorization(), async (req: Request, res: Response) => {
  const result = await emailService.testConnection(securityConfigService.getEmailConfig());
  res.status(result.ok ? 200 : 400).json({
    ok: result.ok,
    error: result.error,
    ticket: res.locals.adminTicket || null,
  });
});

router.post('/send-now', requireAuthorization(), async (req: Request, res: Response) => {
  const result = await emailService.sendOverdue('manual');
  const now = new Date();
  const civil = civilNow(now);
  const slotKey = `manual-${civil.year}-${String(civil.month).padStart(2, '0')}-${String(civil.day).padStart(2, '0')}-${String(civil.hour).padStart(2, '0')}${String(civil.minute).padStart(2, '0')}`;
  const latest = securityConfigService.getEmailConfig();
  securityConfigService.saveEmailConfig({
    ...latest,
    slots: pushSlotRecord(latest.slots, {
      slotKey,
      status: result.ok ? 'sent' : 'failed',
      sentAt: now.toISOString(),
      attempts: 1,
      messageId: result.messageId,
      error: result.error,
    }),
  });
  res.status(result.ok ? 200 : 400).json({
    ok: result.ok,
    error: result.error,
    accepted: result.accepted,
    ticket: res.locals.adminTicket || null,
  });
});

/** Used after a DB reset so a stale ticket cannot survive privileged changes. */
router.post('/revoke-tickets', requireAuthorization(), (req: Request, res: Response) => {
  adminTickets.revokeAll();
  res.json({ ok: true });
});

export default router;
