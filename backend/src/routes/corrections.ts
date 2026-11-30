import { Router, Request, Response, NextFunction } from 'express';
import os from 'os';
import prisma from '../lib/prisma.js';
import { SaleService } from '../services/saleService.js';
import { isLoopback, requireAuthorization } from '../services/adminTicketService.js';

const router = Router();
const saleService = new SaleService();

const CASH_TYPES = ['DOWN_PAYMENT', 'INSTALLMENT', 'CASH_SALE'];
const BACKFILL_SIGNATURE = 'تلقائياً';

/** Diagnostics are read-only and stay on the machine that owns the database. */
function loopbackOnly(req: Request, res: Response, next: NextFunction): void {
  if (!isLoopback(req.ip)) {
    res.status(403).json({ error: 'هذا الإجراء متاح من الجهاز المحلي فقط' });
    return;
  }
  next();
}

const saleSnapshot = async (tx: any, saleId: string) => ({
  sale: await tx.machineSale.findUnique({ where: { id: saleId } }),
  payments: await tx.payment.findMany({ where: { saleId }, orderBy: { createdAt: 'asc' } }),
  installments: await tx.installment.findMany({ where: { saleId }, orderBy: { installmentNo: 'asc' } }),
});

router.get('/duplicates', loopbackOnly, async (req: Request, res: Response) => {
  try {
    const payments = await prisma.payment.findMany({
      include: {
        installments: { select: { installmentNo: true } },
        sale: { include: { customer: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    const groups = new Map<string, typeof payments>();
    for (const p of payments) {
      const key = `${p.saleId}|${p.receiptNumber}|${p.amount}`;
      const bucket = groups.get(key) || [];
      bucket.push(p);
      groups.set(key, bucket);
    }
    const out: unknown[] = [];
    for (const rows of groups.values()) {
      if (rows.length < 2) continue;
      out.push({
        saleId: rows[0].saleId,
        receiptNumber: rows[0].receiptNumber,
        amount: rows[0].amount,
        customerName: rows[0].sale?.customer?.name || null,
        bkCode: rows[0].sale?.customer?.bkCode || null,
        count: rows.length,
        rows: rows.map((p, i) => ({
          id: p.id,
          paymentType: p.paymentType,
          createdAt: p.createdAt,
          paidAt: p.paidAt,
          notes: p.notes,
          backfillCreated: (p.notes || '').includes(BACKFILL_SIGNATURE),
          linkedInstallments: p.installments.map((x) => x.installmentNo),
          deltaMs: i === 0 ? 0 : new Date(p.createdAt).getTime() - new Date(rows[i - 1].createdAt).getTime(),
        })),
      });
    }
    res.json({ groups: out });
  } catch (error) {
    res.status(500).json({ error: 'تعذر فحص التكرارات.' });
  }
});

router.get('/reconciliation', loopbackOnly, async (req: Request, res: Response) => {
  try {
    const sales = await prisma.machineSale.findMany({
      include: { customer: true, installments: true, payments: true },
    });
    const rows: any[] = [];
    for (const s of sales) {
      if (s.status === 'VOIDED') continue;
      const cash = s.payments.filter((p) => CASH_TYPES.includes(p.paymentType)).reduce((a, p) => a + Number(p.amount), 0);
      const reward = s.payments.filter((p) => p.paymentType === 'REWARD').reduce((a, p) => a + Number(p.amount), 0);
      const instPaid = s.installments.reduce((a, i) => a + Number(i.paidAmount), 0);
      const expected = Number(s.downPayment || 0) + instPaid;
      const delta = Math.round((cash + reward - expected) * 100) / 100;
      const row: any = {
        saleId: s.id,
        receiptNumber: s.receiptNumber,
        customerName: s.customer?.name || null,
        bkCode: s.customer?.bkCode || null,
        status: s.status,
        totalPrice: Number(s.totalPrice),
        downPayment: Number(s.downPayment || 0),
        installmentPaid: instPaid,
        cashSum: cash,
        rewardSum: reward,
        recordedPaid: Number(s.paidAmount),
        remaining: Number(s.remainingAmount),
        delta,
      };
      if (Math.abs(delta) > 0.01) {
        // Over-counted rows are often singletons (no receipt twin), so the mismatch
        // itself must expose its payments for preview/void.
        row.payments = s.payments
          .slice()
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
          .map((p) => ({
            id: p.id,
            receiptNumber: p.receiptNumber,
            amount: Number(p.amount),
            paymentType: p.paymentType,
            createdAt: p.createdAt,
            paidAt: p.paidAt,
            notes: p.notes,
            backfillCreated: (p.notes || '').includes(BACKFILL_SIGNATURE),
            linkedInstallments: s.installments
              .filter((i) => i.paymentId === p.id)
              .map((i) => i.installmentNo)
              .sort((a, b) => a - b),
          }));
      }
      rows.push(row);
    }
    res.json({ checked: rows.length, mismatches: rows.filter((r) => Math.abs(r.delta) > 0.01) });
  } catch (error) {
    res.status(500).json({ error: 'تعذر إعداد تقرير المطابقة.' });
  }
});

/** Runs the real delete+replay inside a transaction that is always rolled back. */
router.post('/void-preview', loopbackOnly, async (req: Request, res: Response) => {
  const paymentId = String((req.body || {}).paymentId || '');
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) {
    res.status(404).json({ error: 'الدفع غير موجود' });
    return;
  }
  try {
    await prisma.$transaction(async (tx) => {
      const before = await saleSnapshot(tx, payment.saleId);
      await saleService.replayAfterVoid(tx, paymentId);
      const after = await saleSnapshot(tx, payment.saleId);
      const abort = new Error('preview-rollback') as Error & { predicted?: unknown };
      abort.predicted = { before, after };
      throw abort;
    });
    res.status(500).json({ error: 'تعذرت المعاينة.' });
  } catch (error: any) {
    if (error?.predicted) {
      res.json({ ok: true, paymentId, ...(error.predicted as object) });
      return;
    }
    res.status(400).json({ error: error?.message || 'تعذرت المعاينة.' });
  }
});

router.post('/void', requireAuthorization(), async (req: Request, res: Response) => {
  const paymentId = String((req.body || {}).paymentId || '');
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { sale: true } });
  if (!payment) {
    res.status(404).json({ error: 'الدفع غير موجود' });
    return;
  }
  const before = {
    paidAmount: Number(payment.sale.paidAmount),
    remainingAmount: Number(payment.sale.remainingAmount),
    status: payment.sale.status,
  };
  const result = await saleService.voidPayment(paymentId);
  const afterSale = await prisma.machineSale.findUnique({ where: { id: payment.saleId } });
  const after = {
    paidAmount: Number(afterSale?.paidAmount || 0),
    remainingAmount: Number(afterSale?.remainingAmount || 0),
    status: afterSale?.status || null,
  };
  await prisma.auditLog.create({
    data: {
      action: 'void-payment',
      paymentId,
      saleId: payment.saleId,
      machine: os.hostname(),
      detail: JSON.stringify({
        receiptNumber: payment.receiptNumber,
        amount: Number(payment.amount),
        paymentType: payment.paymentType,
        before,
        after,
      }),
    },
  });
  res.json({ ...result, paymentId, before, after });
});

router.get('/audit', loopbackOnly, async (req: Request, res: Response) => {
  try {
    const rows = await prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    res.json({ rows });
  } catch (error) {
    res.status(500).json({ error: 'تعذر قراءة سجل التدقيق.' });
  }
});

export default router;