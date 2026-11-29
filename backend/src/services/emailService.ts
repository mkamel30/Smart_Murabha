import nodemailer, { type Transporter } from 'nodemailer';

import { BranchConfigService } from './branchConfigService.js';
import { ReportService } from './reportService.js';
import { ExportService } from './exportService.js';
import securityConfigService, { type EmailConfig, type EmailSlotRecord } from './securityConfigService.js';
import { decryptSecret, encryptSecret, encryptionAvailable } from './safeStorageBridge.js';
import { formatDate, formatCurrency } from '../utils/helpers.js';
import { alreadySentToday, pendingSlots, pushSlotRecord, staleSlots, supersededSlots, validateSlotDays } from './emailSchedule.js';

const MAX_TOTAL_RECIPIENTS = 320;
const EMAIL_PATTERN = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/;
const TOP_ROWS_IN_BODY = 10;

export interface MaskedEmailConfig extends Omit<EmailConfig, 'passwordBlob'> {
  passwordSet: boolean;
  encryptionAvailable: boolean;
}

export interface SendResult {
  ok: boolean;
  slotKey?: string;
  messageId?: string;
  accepted?: number;
  error?: string;
}

export class EmailConfigurationError extends Error {}

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeAddress(value: string): string {
  return value.trim().toLowerCase();
}

function cleanList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim()) seen.add(normalizeAddress(entry));
  }
  return [...seen];
}

export class EmailService {
  private readonly branchConfig = new BranchConfigService();
  private readonly reports = new ReportService();
  private readonly exports = new ExportService();

  /** Returns Arabic messages; an empty array means the configuration is usable. */
  validate(config: EmailConfig): string[] {
    const errors: string[] = [];

    if (!config.user.trim() || !EMAIL_PATTERN.test(normalizeAddress(config.user))) {
      errors.push('بريد Gmail غير صحيح.');
    }
    const from = normalizeAddress(config.from) || normalizeAddress(config.user);
    if (!EMAIL_PATTERN.test(from)) errors.push('بريد المرسل غير صحيح.');

    if (!config.host.trim()) errors.push('خادم SMTP مطلوب.');
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      errors.push('منفذ SMTP يجب أن يكون بين 1 و 65535.');
    }

    for (const [field, list] of [['إلى', config.to], ['نسخة', config.cc], ['نسخة مخفية', config.bcc]] as const) {
      for (const address of list) {
        if (!EMAIL_PATTERN.test(normalizeAddress(address))) errors.push(`بريد ${field} غير صحيح: ${address}`);
      }
    }

    const recipients = cleanList(config.to).length + cleanList(config.bcc).length;
    if (recipients === 0) errors.push('يجب إضافة صندوق واحد على الأقل في (إلى) أو (نسخة مخفية).');
    if (recipients > MAX_TOTAL_RECIPIENTS) errors.push(`عدد الصناديق كبير، الحد الأقصى ${MAX_TOTAL_RECIPIENTS}.`);

    if (config.authType !== 'user') errors.push('نوع المصادقة غير مدعوم حالياً.');
    if (!validateSlotDays(config.slotDays)) {
      errors.push('أيام الإرسال يجب أن تكون بين 1 و 28 وبدون تكرار.');
    }

    return [...new Set(errors)];
  }

  sanitizeIncoming(config: EmailConfig): EmailConfig {
    return {
      ...config,
      displayName: (config.displayName || '').trim().slice(0, 80),
      host: (config.host || 'smtp.gmail.com').trim(),
      port: Number(config.port) || 465,
      user: normalizeAddress(config.user),
      from: normalizeAddress(config.from) || normalizeAddress(config.user),
      to: cleanList(config.to),
      cc: cleanList(config.cc),
      bcc: cleanList(config.bcc),
      slotDays: validateSlotDays(config.slotDays.map(Number)) || config.slotDays,
      authType: 'user',
    };
  }

  mask(config: EmailConfig): MaskedEmailConfig {
    const { passwordBlob, ...rest } = config;
    return {
      ...rest,
      passwordSet: Boolean(passwordBlob) || Boolean(process.env.SMTP_PASSWORD),
      encryptionAvailable: encryptionAvailable(),
    };
  }

  /**
   * The stored value is a DPAPI ciphertext; only this method ever produces the plaintext, and it never
   * returns it to a caller that logs or serialises it.
   */
  resolvePassword(config: EmailConfig): string {
    if (config.passwordBlob) return decryptSecret(config.passwordBlob);
    if (process.env.SMTP_PASSWORD) return process.env.SMTP_PASSWORD;
    throw new EmailConfigurationError('لم يتم تعيين كلمة مرور لتطبيق Gmail.');
  }

  /** Single factory so an OAuth2 transport becomes a config addition instead of a rewrite. */
  buildTransport(config: EmailConfig, password: string): Transporter {
    const auth = this.buildAuth(config, password);
    return nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      requireTLS: config.port === 587,
      auth,
      pool: true,
      maxConnections: 1,
      tls: { rejectUnauthorized: true },
    } as Parameters<typeof nodemailer.createTransport>[0]);
  }

  private buildAuth(config: EmailConfig, password: string): Record<string, string> {
    if (config.authType !== 'user') {
      throw new EmailConfigurationError('نوع المصادقة غير مدعوم حالياً.');
    }
    return { user: config.user, pass: password };
  }

  async testConnection(config: EmailConfig): Promise<{ ok: boolean; error?: string }> {
    const errors = this.validate(config);
    if (errors.length) return { ok: false, error: errors.join(' ') };
    if (!config.passwordBlob && !process.env.SMTP_PASSWORD) {
      return { ok: false, error: 'لم يتم تعيين كلمة مرور لتطبيق Gmail.' };
    }
    let transporter: Transporter | null = null;
    try {
      transporter = this.buildTransport(config, this.resolvePassword(config));
      await transporter.verify();
      return { ok: true };
    } catch (error: any) {
      return { ok: false, error: describeSmtpError(error) };
    } finally {
      transporter?.close();
    }
  }

  async buildReport(): Promise<{ html: string; attachment: Buffer; filename: string; stats: ReportStats }> {
    const [{ overdue, summary }, workbook] = await Promise.all([
      this.reports.overdueReport(),
      this.exports.exportOverdue(),
    ]);

    const customers = Object.values(summary.byCustomer)
      .map((entry) => ({
        name: entry.customer.name,
        bkCode: entry.customer.bkCode,
        phone: entry.customer.phone || '',
        department: entry.customer.department || '',
        count: entry.count,
        amount: Math.round(entry.amount * 100) / 100,
      }))
      .sort((a, b) => b.amount - a.amount);

    const sheet = workbook.addWorksheet('ملخص العملاء');
    sheet.columns = [
      { header: 'الاسم', key: 'name', width: 28 },
      { header: 'كود العميل', key: 'bkCode', width: 16 },
      { header: 'رقم الهاتف', key: 'phone', width: 16 },
      { header: 'عدد الأقساط المتأخرة', key: 'count', width: 20 },
      { header: 'إجمالي المستحق', key: 'amount', width: 18 },
    ];
    for (const customer of customers) sheet.addRow(customer);
    const totalsRow = sheet.addRow({
      name: 'الإجمالي',
      count: customers.reduce((sum, c) => sum + c.count, 0),
      amount: Math.round(customers.reduce((sum, c) => sum + c.amount, 0) * 100) / 100,
    });
    totalsRow.font = { bold: true };

    const buffer = (await workbook.xlsx.writeBuffer()) as unknown as Buffer;
    const branchName = this.branchConfig.getConfig().branchName || 'غير محدد';
    const now = new Date();
    const totalAmount = Math.round(customers.reduce((sum, c) => sum + c.amount, 0) * 100) / 100;

    const stats: ReportStats = {
      branchName,
      date: formatDate(now),
      customerCount: customers.length,
      installmentCount: overdue.length,
      totalAmount,
      top: customers.slice(0, TOP_ROWS_IN_BODY),
    };

    return {
      html: this.renderShortReport(stats),
      attachment: buffer,
      filename: `overdue-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}.xlsx`,
      stats,
    };
  }

  private renderShortReport(stats: ReportStats): string {
    const cell = 'style="border:1px solid #d7dce5;padding:8px 10px;font-size:13px;"';
    const head = `${cell}background:#0A2472;color:#ffffff;font-weight:bold;`;
    const rows = stats.top
      .map(
        (customer, index) => `<tr>
          <td ${cell}>${index + 1}</td>
          <td ${cell}>${escapeHtml(customer.name)}</td>
          <td ${cell}>${escapeHtml(customer.bkCode)}</td>
          <td ${cell}>${escapeHtml(customer.phone || '—')}</td>
          <td ${cell} style="border:1px solid #d7dce5;padding:8px 10px;font-size:13px;text-align:center;">${customer.count}</td>
          <td ${cell}>${escapeHtml(formatCurrency(customer.amount))}</td>
        </tr>`,
      )
      .join('');

    const empty = stats.customerCount === 0
      ? '<p style="font-size:14px;color:#0f766e;">لا توجد أقساط متأخرة حتى تاريخه.</p>'
      : `<table style="border-collapse:collapse;width:100%;" dir="rtl">
          <thead>
            <tr><th ${head}>#</th><th ${head}>الاسم</th><th ${head}>كود العميل</th><th ${head}>الهاتف</th><th ${head}>الأقساط</th><th ${head}>المتأخر</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>`;

    return `<div dir="rtl" lang="ar" style="font-family:Tahoma,Arial,sans-serif;color:#1e293b;max-width:760px;margin:0 auto;">
      <h2 style="color:#0A2472;font-size:18px;margin-bottom:4px;">تقرير المتأخرات — ${escapeHtml(stats.branchName)}</h2>
      <p style="color:#64748b;font-size:13px;margin-top:0;">التاريخ: ${escapeHtml(stats.date)}</p>
      <table style="border-collapse:collapse;width:100%;margin:12px 0;" dir="rtl">
        <tr>
          <td ${cell}>عدد العملاء: <b>${stats.customerCount}</b></td>
          <td ${cell}>عدد الأقساط المتأخرة: <b>${stats.installmentCount}</b></td>
          <td ${cell}>إجمالي المستحق: <b>${escapeHtml(formatCurrency(stats.totalAmount))}</b></td>
        </tr>
      </table>
      ${stats.customerCount > TOP_ROWS_IN_BODY ? `<p style="font-size:13px;color:#475569;">أعلى ${TOP_ROWS_IN_BODY} عملاء بالقيمة، والتفاصيل الكاملة في الملف المرفق.</p>` : ''}
      ${empty}
      <p style="font-size:12px;color:#94a3b8;margin-top:16px;">رسالة آلية من نظام Smart Murabha.</p>
    </div>`;
  }

  async sendOverdue(trigger: 'manual' | 'schedule', slotKey?: string): Promise<SendResult> {
    const config = securityConfigService.getEmailConfig();
    const errors = this.validate(config);
    if (errors.length) return { ok: false, slotKey, error: errors.join(' ') };
    if (!config.enabled && trigger === 'schedule') return { ok: false, slotKey, error: 'الإرسال التلقائي غير مُفعّل.' };

    const recipients = cleanList(config.to).length + cleanList(config.bcc).length;
    let transporter: Transporter | null = null;
    try {
      const report = await this.buildReport();
      const password = this.resolvePassword(config);
      transporter = this.buildTransport(config, password);
      const info = await transporter.sendMail({
        from: `"${config.displayName || report.stats.branchName}" <${config.from || config.user}>`,
        to: config.to.length ? config.to : undefined,
        cc: config.cc.length ? config.cc : undefined,
        bcc: config.bcc.length ? config.bcc : undefined,
        subject: `تقرير المتأخرات — ${report.stats.branchName} — ${report.stats.date}`,
        html: report.html,
        attachments: [{
          filename: report.filename,
          content: report.attachment,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }],
      });
      return { ok: true, slotKey, messageId: info.messageId, accepted: recipients };
    } catch (error: any) {
      return { ok: false, slotKey, error: describeSmtpError(error) };
    } finally {
      transporter?.close();
    }
  }

  /**
   * Sends at most one due slot per tick, recording the attempt before the network call so a crash
   * cannot double-send the same slot.
   */
  async runDueSlots(now: Date = new Date()): Promise<{ ran: boolean; reason?: string; result?: SendResult }> {
    const config = securityConfigService.getEmailConfig();
    if (!config.enabled) return { ran: false, reason: 'disabled' };

    const expired = [...staleSlots(config, config.slots, now), ...supersededSlots(config, config.slots, now)];
    if (expired.length) {
      // Record the gap once so the operator sees why an old slot was never delivered.
      let slots = config.slots;
      for (const slot of expired) {
        slots = pushSlotRecord(slots, {
          slotKey: slot.slotKey,
          status: 'skipped',
          sentAt: now.toISOString(),
          attempts: 0,
          error: 'تم تجاوز الموعد، وأُرسل التقرير الأحدث بدلاً منه',
        });
      }
      securityConfigService.saveEmailConfig({ ...config, slots });
    }

    const fresh = expired.length ? securityConfigService.getEmailConfig() : config;
    const due = pendingSlots(fresh, fresh.slots, now);
    if (due.length === 0) return { ran: false, reason: 'no-slot' };
    if (alreadySentToday(fresh.slots, now)) return { ran: false, reason: 'sent-today' };

    const slot = due[0];
    const previous = fresh.slots.find((record) => record.slotKey === slot.slotKey);
    const attempts = (previous?.attempts || 0) + 1;
    const persisted = pushSlotRecord(fresh.slots, {
      slotKey: slot.slotKey,
      status: 'failed',
      sentAt: now.toISOString(),
      attempts,
      error: 'محاولة قائمة',
    });
    securityConfigService.saveEmailConfig({ ...fresh, slots: persisted });

    const result = await this.sendOverdue('schedule', slot.slotKey);
    const finalRecord: EmailSlotRecord = result.ok
      ? { slotKey: slot.slotKey, status: 'sent', sentAt: now.toISOString(), attempts, messageId: result.messageId }
      : { slotKey: slot.slotKey, status: 'failed', sentAt: now.toISOString(), attempts, error: result.error };

    const latest = securityConfigService.getEmailConfig();
    securityConfigService.saveEmailConfig({ ...latest, slots: pushSlotRecord(latest.slots, finalRecord) });

    // One failure already spent the attempt budget for a first run; stop after 3 without retry storms.
    return { ran: true, result };
  }

  async storePassword(config: EmailConfig, plainPassword: string): Promise<EmailConfig> {
    if (!encryptionAvailable() && process.env.NODE_ENV === 'production') {
      throw new EmailConfigurationError(
        'تعذر تشفير كلمة المرور على هذا الجهاز، لذلك لن يتم حفظها. أعد المحاولة من الجهاز الرئيسي.',
      );
    }
    const blob = encryptionAvailable() ? encryptSecret(plainPassword) : null;
    if (!blob) {
      // Dev fallback keeps the secret in the environment only, never on disk.
      if (!process.env.SMTP_PASSWORD) {
        throw new EmailConfigurationError(
          'تعذر تشفير كلمة المرور (safeStorage غير متاح). استخدم النسخة المُثبّتة من البرنامج أو ضبط SMTP_PASSWORD للتطوير.',
        );
      }
      return { ...config, passwordBlob: null, passwordSetAt: new Date().toISOString() };
    }
    return { ...config, passwordBlob: blob, passwordSetAt: new Date().toISOString() };
  }
}

interface ReportStats {
  branchName: string;
  date: string;
  customerCount: number;
  installmentCount: number;
  totalAmount: number;
  top: Array<{ name: string; bkCode: string; phone: string; department: string; count: number; amount: number }>;
}

function describeSmtpError(error: any): string {
  const code = error?.responseCode || error?.code;
  if (code === 535 || /auth/i.test(String(error?.message))) {
    return 'رفض Gmail بيانات الدخول. تأكد من استخدام كلمة مرور تطبيق (App Password) وليس كلمة مرور الحساب.';
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(String(error?.code))) return 'تعذر الوصول إلى خادم البريد، تحقق من الإنترنت.';
  if (/ECONNREFUSED|ETIMEDOUT/i.test(String(error?.code))) return 'تعذر الاتصال بخادم SMTP على المنفذ المحدد.';
  if (String(error?.message).includes('SAFE_STORAGE_UNAVAILABLE')) {
    return 'تعذر فك تشفير كلمة المرور على هذا الجهاز. أعد إدخال كلمة مرور التطبيق.';
  }
  if (String(error?.message).includes('SECRET_UNREADABLE')) {
    return 'كلمة المرور المحفوظة لا يمكن قراءتها على هذا الجهاز (نُسخت من جهاز آخر؟). أعد إدخالها.';
  }
  return String(error?.message || 'فشل الإرسال').slice(0, 200);
}

export const emailService = new EmailService();
export default emailService;
