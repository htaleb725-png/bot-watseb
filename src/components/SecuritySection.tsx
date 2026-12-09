import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, Mail, Save, Send, XCircle } from 'lucide-react';
import {
  ApiError,
  fetchSecuritySettings,
  saveRecoveryEmail,
  sendRecoveryTestEmail,
  updateAdminPassword,
} from '../lib/api';
import type { SecuritySettingsResponse } from '../types';

interface SecuritySectionProps {
  token: string;
  onNotify: (type: 'success' | 'error', text: string) => void;
}

export function SecuritySection({ token, onNotify }: SecuritySectionProps) {
  const [settings, setSettings] = useState<SecuritySettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const [emailInput, setEmailInput] = useState('');
  const [savingEmail, setSavingEmail] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchSecuritySettings(token)
      .then((res) => {
        if (!cancelled) {
          setSettings(res);
          setEmailInput(res.recoveryEmail || res.configuredSenderEmail || '');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          onNotify('error', err instanceof Error ? err.message : 'تعذر تحميل إعدادات الأمان.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, onNotify]);

  async function handleSaveEmail(e: FormEvent) {
    e.preventDefault();
    setSavingEmail(true);
    try {
      const res = await saveRecoveryEmail(token, emailInput.trim());
      setSettings((prev) => (prev ? { ...prev, recoveryEmail: res.recoveryEmail } : prev));
      setEmailInput(res.recoveryEmail);
      onNotify('success', res.message);
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'تعذر حفظ البريد الإلكتروني.');
    } finally {
      setSavingEmail(false);
    }
  }

  async function handleTestEmail() {
    setTestingEmail(true);
    try {
      const res = await sendRecoveryTestEmail(token, emailInput.trim() || undefined);
      onNotify('success', res.message);
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'تعذر إرسال رسالة الاختبار.');
    } finally {
      setTestingEmail(false);
    }
  }

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    if (newPassword.trim().length < 6) {
      onNotify('error', 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      onNotify('error', 'كلمتا المرور الجديدتان غير متطابقتين.');
      return;
    }

    setSavingPassword(true);
    try {
      const res = await updateAdminPassword(token, currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      onNotify('success', res.message);
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'تعذر تحديث كلمة المرور.');
    } finally {
      setSavingPassword(false);
    }
  }

  if (loading || !settings) {
    return (
      <div className="space-y-6">
        <div className="h-56 bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="h-56 bg-white border border-slate-200 rounded-xl animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {/* Gmail Recovery Linking Card */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-200">
          <div>
            <h2 className="text-lg font-bold text-slate-900">
              ربط حساب Gmail لاستعادة كلمة المرور
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              عند نسيان كلمة المرور، يرسل الخادم رمز تحقق من 6 أرقام إلى هذا البريد لفتح لوحة التحكم
              وتحديث كلمة المرور فوراً.
            </p>
          </div>
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold shrink-0">
            {settings.gmailConfigured ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                <span className="text-emerald-700">خدمة Gmail مفعّلة على الخادم</span>
              </>
            ) : (
              <>
                <XCircle className="w-4 h-4 text-amber-700" />
                <span className="text-amber-700">بانتظار ضبط مفاتيح Gmail</span>
              </>
            )}
          </div>
        </div>

        <form onSubmit={handleSaveEmail} className="space-y-4">
          <div>
            <label
              htmlFor="recovery-gmail-input"
              className="block text-sm font-medium text-slate-800 mb-2"
            >
              بريد Gmail المستلم لرموز الاستعادة
            </label>
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <input
                  id="recovery-gmail-input"
                  type="email"
                  dir="ltr"
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="yourname@gmail.com"
                  className="w-full h-11 rounded-lg border border-slate-300 bg-white pr-10 pl-3.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                />
                <Mail className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>

              <button
                type="submit"
                disabled={savingEmail || !emailInput.trim()}
                className="h-11 px-5 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Save className="w-4 h-4" />
                <span>{savingEmail ? 'جاري الحفظ...' : 'حفظ وربط البريد'}</span>
              </button>

              <button
                type="button"
                onClick={handleTestEmail}
                disabled={testingEmail || !emailInput.trim() || !settings.gmailConfigured}
                className="h-11 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-800 text-sm font-medium inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Send className="w-4 h-4" />
                <span>{testingEmail ? 'جاري الإرسال...' : 'إرسال رسالة اختبار'}</span>
              </button>
            </div>
          </div>
        </form>

        {!settings.gmailConfigured && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 space-y-2">
            <p className="font-semibold text-slate-900">
              خطوات تفعيل الإرسال الحقيقي عبر Gmail (مرة واحدة فقط):
            </p>
            <ol className="list-decimal list-inside space-y-1 text-xs sm:text-sm text-slate-600 leading-relaxed">
              <li>
                من حسابك في Google، فعّل التحقق بخطوتين ثم أنشئ{' '}
                <span className="font-semibold text-slate-800">كلمة مرور التطبيقات (App Password)</span>{' '}
                المكونة من 16 حرفاً.
              </li>
              <li>
                أضف في إعدادات الأسرار (<span className="font-mono">Settings &gt; Secrets</span> أو
                في Render / Koyeb) المتغيرين:{' '}
                <span className="font-mono font-semibold text-slate-900">GMAIL_USER</span> (بريدك)
                و <span className="font-mono font-semibold text-slate-900">GMAIL_APP_PASSWORD</span>{' '}
                (كلمة مرور التطبيقات).
              </li>
              <li>بعد إضافتهما، اضغط "إرسال رسالة اختبار" أعلاه للتأكد من وصول الرسائل فوراً.</li>
            </ol>
          </div>
        )}
      </section>

      {/* Update Admin Password Directly */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
        <div className="flex items-center justify-between gap-4 pb-5 border-b border-slate-200">
          <div>
            <h2 className="text-lg font-bold text-slate-900">تحديث كلمة مرور لوحة التحكم</h2>
            <p className="text-sm text-slate-600 mt-1">
              غيّر كلمة مرور الإدارة في أي وقت مع تشفير فوري على الخادم.
            </p>
          </div>
          <KeyRound className="w-5 h-5 text-slate-400 shrink-0" />
        </div>

        {settings.envPasswordActive ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950 leading-relaxed">
            كلمة المرور حالياً تُقرأ من متغير البيئة{' '}
            <span className="font-mono font-semibold">ADMIN_PASSWORD</span> على الخادم. لتغييرها،
            حدّث قيمة <span className="font-mono font-semibold">ADMIN_PASSWORD</span> في إعدادات
            الأسرار أو الاستضافة (Render / Koyeb).
          </div>
        ) : (
          <form onSubmit={handleChangePassword} className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            <div>
              <label
                htmlFor="current-pass"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                كلمة المرور الحالية
              </label>
              <input
                id="current-pass"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>

            <div>
              <label htmlFor="new-pass" className="block text-xs font-medium text-slate-700 mb-1.5">
                كلمة المرور الجديدة
              </label>
              <input
                id="new-pass"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="6 أحرف على الأقل"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>

            <div>
              <label
                htmlFor="confirm-new-pass"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                تأكيد كلمة المرور الجديدة
              </label>
              <input
                id="confirm-new-pass"
                type="password"
                autoComplete="new-password"
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder="أعد كتابة كلمة المرور"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>

            <div className="md:col-span-3 pt-1">
              <button
                type="submit"
                disabled={savingPassword || !currentPassword || !newPassword}
                className="h-10 px-5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
              >
                <KeyRound className="w-4 h-4" />
                <span>{savingPassword ? 'جاري التحديث...' : 'تحديث كلمة المرور'}</span>
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
