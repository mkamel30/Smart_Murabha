import { useEffect, useState } from 'react';
import { Lock, Eye, EyeOff, Copy, Check } from 'lucide-react';
import { Modal } from './Modal';

interface OtpModalProps {
  isOpen: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  secret?: string;
  onConfirm: (code: string) => void;
  onClose: () => void;
}

export function OtpModal({
  isOpen,
  title,
  description,
  confirmLabel,
  busy = false,
  secret,
  onConfirm,
  onClose,
}: OtpModalProps) {
  const [code, setCode] = useState('');
  const [revealSecret, setRevealSecret] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setCode('');
      setRevealSecret(false);
      setCopied(false);
    }
  }, [isOpen]);

  const submit = () => {
    if (code.length === 6 && !busy) onConfirm(code);
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title}>
      <div className="text-center">
        <div className="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <Lock className="w-8 h-8 text-[#0A2472]" />
        </div>
        <p className="text-sm text-slate-500 mb-6">{description}</p>

        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(event) => setCode(event.target.value.replace(/[^0-9]/g, ''))}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit();
          }}
          placeholder="000000"
          aria-label="رمز التحقق"
          className="w-full px-4 py-3 bg-slate-50 border-2 border-slate-200 rounded-xl text-center text-3xl font-bold tracking-[1em] focus:border-[#0A2472] focus:outline-none transition-colors"
        />

        {secret && (
          <div className="mt-4 bg-slate-50 border border-slate-200 rounded-xl p-3 text-right">
            <div className="text-[11px] text-slate-500 mb-1.5">مفتاح هذا الجهاز للتسجيل في تطبيق المصادقة:</div>
            <div className="flex items-center gap-2">
              <code dir="ltr" className="flex-1 text-xs font-mono text-slate-700 break-all">
                {revealSecret ? secret : '••••••••••••••••••••••••'}
              </code>
              <button
                type="button"
                onClick={() => setRevealSecret((value) => !value)}
                className="text-[11px] px-2 py-1 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 shrink-0"
                aria-pressed={revealSecret}
              >
                {revealSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                <span className="sr-only">إظهار المفتاح</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(secret);
                  setCopied(true);
                }}
                className="text-[11px] px-2 py-1 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 shrink-0 flex items-center gap-1"
              >
                {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
                نسخ
              </button>
            </div>
          </div>
        )}

        <div className="flex gap-3 mt-8">
          <button
            type="button"
            onClick={submit}
            disabled={busy || code.length < 6}
            className="flex-1 py-3 bg-[#0A2472] text-white rounded-xl font-bold hover:bg-blue-900 transition-colors disabled:opacity-50"
          >
            {busy ? 'جاري التحقق...' : confirmLabel}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-3 bg-slate-100 text-slate-600 rounded-xl font-bold hover:bg-slate-200 transition-colors"
          >
            إلغاء
          </button>
        </div>
      </div>
    </Modal>
  );
}
