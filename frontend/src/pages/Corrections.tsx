import { Fragment, useCallback, useEffect, useState } from 'react';
import { correctionsApi } from '@/api/client';
import { PrimaryButton, SecondaryButton } from '@/lib/Actions';
import { OtpModal } from '@/lib/OtpModal';
import { useToast } from '@/lib/toast';
import { Wrench, RefreshCw, AlertTriangle, ShieldCheck, History, Eye } from 'lucide-react';

interface DuplicateRow {
  id: string;
  paymentType: string;
  createdAt: string;
  paidAt: string;
  notes: string | null;
  backfillCreated: boolean;
  linkedInstallments: number[];
  deltaMs: number;
}

interface DuplicateGroup {
  saleId: string;
  receiptNumber: string;
  amount: string;
  customerName: string | null;
  bkCode: string | null;
  count: number;
  rows: DuplicateRow[];
}

interface MismatchPayment {
  id: string;
  receiptNumber: string;
  amount: number;
  paymentType: string;
  createdAt: string;
  paidAt: string;
  notes: string | null;
  backfillCreated: boolean;
  linkedInstallments: number[];
}

interface Mismatch {
  saleId: string;
  receiptNumber: string;
  customerName: string | null;
  bkCode: string | null;
  status: string;
  totalPrice: number;
  cashSum: number;
  rewardSum: number;
  recordedPaid: number;
  remaining: number;
  delta: number;
  payments?: MismatchPayment[];
}

interface Snapshot {
  sale: { paidAmount: string; remainingAmount: string; status: string } | null;
  payments: Array<{ id: string; amount: string; receiptNumber: string; paymentType: string }>;
  installments: Array<{ installmentNo: number; paidAmount: string; isPaid: boolean; paymentId: string | null; receiptNumber: string | null }>;
}

interface Preview {
  paymentId: string;
  before: Snapshot;
  after: Snapshot;
}

interface AuditRow {
  id: string;
  action: string;
  paymentId: string | null;
  saleId: string | null;
  machine: string;
  detail: string;
  createdAt: string;
}

const fmt = (n: unknown) => Number(n || 0).toLocaleString('ar-EG');
const when = (iso: string) => new Date(iso).toLocaleString('ar-EG');

export default function Corrections() {
  const { showToast } = useToast();
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [mismatches, setMismatches] = useState<Mismatch[]>([]);
  const [checked, setChecked] = useState(0);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [localOnly, setLocalOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [otpFor, setOtpFor] = useState<string | null>(null);
  const [voidBusy, setVoidBusy] = useState(false);
  const [expandedSale, setExpandedSale] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [dup, rec, aud] = await Promise.all([
        correctionsApi.duplicates(),
        correctionsApi.reconciliation(),
        correctionsApi.audit(),
      ]);
      setGroups(dup.groups || []);
      setMismatches(rec.mismatches || []);
      setChecked(rec.checked || 0);
      setAudit(aud.rows || []);
      setLocalOnly(false);
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 403) setLocalOnly(true);
      else showToast('تعذر تحميل أدوات التصحيح.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const openPreview = async (paymentId: string) => {
    setPreviewBusy(true);
    try {
      const result = await correctionsApi.voidPreview(paymentId);
      setPreview({ paymentId, before: result.before, after: result.after });
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      showToast(message || 'تعذرت المعاينة.', 'error');
    } finally {
      setPreviewBusy(false);
    }
  };

  const confirmVoid = async (code: string) => {
    if (!otpFor) return;
    setVoidBusy(true);
    try {
      const result = await correctionsApi.void(otpFor, { code });
      showToast(result.message || 'تم إلغاء الدفعة وإعادة توزيع الأرصدة.', 'success');
      setOtpFor(null);
      setPreview(null);
      await loadAll();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      showToast(message || 'فشل إلغاء الدفعة.', 'error');
    } finally {
      setVoidBusy(false);
    }
  };

  if (localOnly) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-6 text-sm text-amber-800">
        أدوات التصحيح متاحة فقط من الجهاز المضيف الذي يعمل عليه البرنامج. افتح الإعدادات من ذلك الجهاز.
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-300">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
        <div className="flex items-center justify-between gap-3 mb-2">
          <div className="flex items-center gap-3">
            <Wrench className="w-5 h-5 text-[#0A2472]" />
            <h2 className="text-lg font-bold text-slate-800">أدوات التصحيح</h2>
          </div>
          <SecondaryButton type="button" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            تحديث
          </SecondaryButton>
        </div>
        <p className="text-sm text-slate-500">
          فحص تكرار الدفعات ومطابقة أرصدة المبيعات. الإلغاء يتطلب رمز الأمان ويعيد توزيع الأرصدة تلقائياً داخل معاملة واحدة، ويُسجل في سجل التدقيق.
        </p>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
        <div className="flex items-center gap-3 mb-4">
          <ShieldCheck className="w-5 h-5 text-[#0A2472]" />
          <h3 className="font-bold text-slate-800">مطابقة المبيعات ({checked} بيعاً مفحوصاً)</h3>
        </div>
        {mismatches.length === 0 ? (
          <p className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-3">كل المبيعات مطابقة: مجموع الدفعات يساوي المقدم + مدفوع الأقساط.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-right text-slate-500 border-b border-slate-200">
                  <th className="py-2 px-2">العميل</th>
                  <th className="py-2 px-2">إيصال البيع</th>
                  <th className="py-2 px-2">نقدي</th>
                  <th className="py-2 px-2">إعفاءات</th>
                  <th className="py-2 px-2">المسجل</th>
                  <th className="py-2 px-2">الفرق</th>
                  <th className="py-2 px-2">إجراء</th>
                </tr>
              </thead>
              <tbody>
                {mismatches.map((m) => (
                  <Fragment key={m.saleId}>
                    <tr className="border-b border-slate-100">
                      <td className="py-2 px-2">{m.customerName || '—'} <span className="text-slate-400">({m.bkCode || '—'})</span></td>
                      <td className="py-2 px-2 font-mono text-xs" dir="ltr">{m.receiptNumber}</td>
                      <td className="py-2 px-2">{fmt(m.cashSum)}</td>
                      <td className="py-2 px-2">{fmt(m.rewardSum)}</td>
                      <td className="py-2 px-2">{fmt(m.recordedPaid)}</td>
                      <td className={`py-2 px-2 font-bold ${m.delta > 0 ? 'text-red-600' : 'text-amber-600'}`}>{m.delta > 0 ? '+' : ''}{fmt(m.delta)}</td>
                      <td className="py-2 px-2">
                        {m.payments && m.payments.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setExpandedSale((cur) => (cur === m.saleId ? null : m.saleId))}
                            className="inline-flex items-center gap-1 px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg font-bold text-slate-700 text-xs"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            {expandedSale === m.saleId ? 'إخفاء الدفعات' : 'عرض الدفعات'}
                          </button>
                        )}
                      </td>
                    </tr>
                    {expandedSale === m.saleId && m.payments && (
                      <tr className="border-b border-slate-100 bg-slate-50/60">
                        <td colSpan={7} className="py-3 px-4">
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-right text-slate-500 border-b border-slate-200">
                                  <th className="py-1.5 px-2">الإيصال</th>
                                  <th className="py-1.5 px-2">المبلغ</th>
                                  <th className="py-1.5 px-2">التسجيل</th>
                                  <th className="py-1.5 px-2">النوع</th>
                                  <th className="py-1.5 px-2">أقساط مربوطة</th>
                                  <th className="py-1.5 px-2">المصدر</th>
                                  <th className="py-1.5 px-2">إجراء</th>
                                </tr>
                              </thead>
                              <tbody>
                                {m.payments.map((p) => (
                                  <tr key={p.id} className="border-b border-slate-100">
                                    <td className="py-1.5 px-2 font-mono" dir="ltr">{p.receiptNumber}</td>
                                    <td className="py-1.5 px-2">{fmt(p.amount)} ج.م</td>
                                    <td className="py-1.5 px-2">{when(p.createdAt)}</td>
                                    <td className="py-1.5 px-2">{p.paymentType}</td>
                                    <td className="py-1.5 px-2">{p.linkedInstallments.length ? p.linkedInstallments.join('، ') : 'بدون ربط'}</td>
                                    <td className="py-1.5 px-2">{p.backfillCreated ? <span className="text-amber-700 font-bold">تصحيح تلقائي</span> : 'إدخال مستخدم'}</td>
                                    <td className="py-1.5 px-2">
                                      <button
                                        type="button"
                                        onClick={() => void openPreview(p.id)}
                                        disabled={previewBusy}
                                        className="inline-flex items-center gap-1 px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg font-bold text-slate-700 disabled:opacity-50"
                                      >
                                        <Eye className="w-3.5 h-3.5" />
                                        معاينة الإلغاء
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
        <div className="flex items-center gap-3 mb-4">
          <AlertTriangle className="w-5 h-5 text-amber-600" />
          <h3 className="font-bold text-slate-800">مجموعات الإيصالات المكررة ({groups.length})</h3>
        </div>
        {groups.length === 0 ? (
          <p className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-3">لا توجد دفعات مكررة بنفس الإيصال والمبلغ على نفس البيع.</p>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={`${g.saleId}|${g.receiptNumber}|${g.amount}`} className="border border-slate-200 rounded-lg p-4">
                <div className="flex flex-wrap items-center gap-2 mb-3 text-sm">
                  <span className="font-mono text-xs bg-slate-100 rounded px-2 py-1" dir="ltr">{g.receiptNumber}</span>
                  <span className="font-bold">{fmt(g.amount)} ج.م</span>
                  <span className="text-slate-500">{g.customerName || '—'} ({g.bkCode || '—'})</span>
                  <span className="text-red-600 font-bold">{g.count} صفوف</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-right text-slate-500 border-b border-slate-200">
                        <th className="py-1.5 px-2">التسجيل</th>
                        <th className="py-1.5 px-2">الفارق</th>
                        <th className="py-1.5 px-2">النوع</th>
                        <th className="py-1.5 px-2">أقساط مربوطة</th>
                        <th className="py-1.5 px-2">المصدر</th>
                        <th className="py-1.5 px-2">إجراء</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.rows.map((r) => (
                        <tr key={r.id} className="border-b border-slate-100">
                          <td className="py-1.5 px-2">{when(r.createdAt)}</td>
                          <td className="py-1.5 px-2 font-mono" dir="ltr">{r.deltaMs === 0 ? '—' : `${r.deltaMs} ms`}</td>
                          <td className="py-1.5 px-2">{r.paymentType}</td>
                          <td className="py-1.5 px-2">{r.linkedInstallments.length ? r.linkedInstallments.join('، ') : 'بدون ربط'}</td>
                          <td className="py-1.5 px-2">{r.backfillCreated ? <span className="text-amber-700 font-bold">تصحيح تلقائي</span> : 'إدخال مستخدم'}</td>
                          <td className="py-1.5 px-2">
                            <button
                              type="button"
                              onClick={() => void openPreview(r.id)}
                              disabled={previewBusy}
                              className="inline-flex items-center gap-1 px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg font-bold text-slate-700 disabled:opacity-50"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              معاينة الإلغاء
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {preview && (
        <div className="bg-white rounded-xl shadow-sm border-2 border-[#0A2472]/30 p-6">
          <h3 className="font-bold text-slate-800 mb-3">معاينة نتيجة الإلغاء (لم يُنفذ شيء بعد)</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
            {(['before', 'after'] as const).map((side) => {
              const snap = preview[side];
              return (
                <div key={side} className={`rounded-lg border p-4 ${side === 'after' ? 'border-emerald-300 bg-emerald-50/50' : 'border-slate-200 bg-slate-50'}`}>
                  <div className="font-bold mb-2">{side === 'before' ? 'قبل' : 'بعد'}</div>
                  <div>المسجل: {fmt(snap.sale?.paidAmount)} ج.م</div>
                  <div>المتبقي: {fmt(snap.sale?.remainingAmount)} ج.م</div>
                  <div>الحالة: {snap.sale?.status}</div>
                  <div>عدد الدفعات: {snap.payments.length}</div>
                  <div className="mt-2 text-xs text-slate-500">
                    الأقساط: {snap.installments.map((i) => `${i.installmentNo}:${i.isPaid ? 'مدفوع' : 'غير مدفوع'}`).join('، ')}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="text-xs text-slate-500 mt-3">
            المعاينة نُفذت داخل معاملة تم التراجع عنها بالكامل؛ لا يوجد أي تغيير على البيانات حتى تؤكد برمز الأمان.
          </p>
          <div className="flex justify-end gap-2 mt-4">
            <SecondaryButton type="button" onClick={() => setPreview(null)}>إغلاق المعاينة</SecondaryButton>
            <PrimaryButton type="button" onClick={() => setOtpFor(preview.paymentId)}>تأكيد الإلغاء برمز الأمان</PrimaryButton>
          </div>
        </div>
      )}

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
        <div className="flex items-center gap-3 mb-4">
          <History className="w-5 h-5 text-[#0A2472]" />
          <h3 className="font-bold text-slate-800">سجل التدقيق ({audit.length})</h3>
        </div>
        {audit.length === 0 ? (
          <p className="text-sm text-slate-500">لا توجد إجراءات تصحيح مسجلة بعد.</p>
        ) : (
          <div className="space-y-2 text-sm">
            {audit.map((a) => {
              let detail: any = {};
              try { detail = JSON.parse(a.detail); } catch { /* keep raw */ }
              return (
                <div key={a.id} className="border border-slate-100 rounded-lg p-3 flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 text-xs">{when(a.createdAt)}</span>
                  <span className="font-bold">{a.action === 'void-payment' ? 'إلغاء دفعة' : a.action}</span>
                  <span className="font-mono text-xs" dir="ltr">{detail.receiptNumber || a.paymentId}</span>
                  <span>{fmt(detail.amount)} ج.م</span>
                  <span className="text-xs text-slate-500">
                    {fmt(detail.before?.paidAmount)} ← {fmt(detail.after?.paidAmount)}
                  </span>
                  <span className="text-xs text-slate-400" dir="ltr">{a.machine}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <OtpModal
        isOpen={otpFor !== null}
        title="تأكيد إلغاء الدفعة"
        description="أدخل رمز الأمان من تطبيق المصادقة لهذا الجهاز. سيُحذف الصف المكرر وتُعاد توزيع الأرصدة داخل معاملة واحدة."
        confirmLabel="تأكيد الإلغاء"
        busy={voidBusy}
        onConfirm={(code) => void confirmVoid(code)}
        onClose={() => setOtpFor(null)}
      />
    </div>
  );
}