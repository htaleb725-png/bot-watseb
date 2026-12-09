import { useState, type FormEvent } from 'react';
import { ArrowRight, Eye, EyeOff, KeyRound, Lock, Mail, ShieldCheck } from 'lucide-react';
import {
  ApiError,
  confirmPasswordReset,
  loginAdmin,
  requestPasswordResetEmail,
  setupFirstRunPassword,
} from '../lib/api';
import type { AuthStateResponse } from '../types';

const OFFICE_IMAGE_URL = '/src/assets/images/office_nasiriyah_facade_1796851821254.jpg';

type GateMode = 'login' | 'setup' | 'forgot_request' | 'forgot_verify';

interface LoginGateProps {
  authState: AuthStateResponse;
  onAuthenticated: (token: string) => void;
}

export function LoginGate({ authState, onAuthenticated }: LoginGateProps) {
  const [mode, setMode] = useState<GateMode>(authState.needsSetup ? 'setup' : 'login');

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [imageError, setImageError] = useState(false);

  function switchMode(next: GateMode) {
    setMode(next);
    setError(null);
    setInfoMessage(null);
  }

  async function handleLoginOrSetup(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);

    if (mode === 'setup') {
      if (password.trim().length < 6) {
        setError('يرجى إدخال كلمة مرور لا تقل عن 6 أحرف.');
        return;
      }
      if (password !== confirmPassword) {
        setError('كلمتا المرور غير متطابقتين.');
        return;
      }
    } else if (!password) {
      setError('يرجى إدخال كلمة مرور الإدارة.');
      return;
    }

    setLoading(true);
    try {
      const result =
        mode === 'setup'
          ? await setupFirstRunPassword(password, recoveryEmail.trim() || undefined)
          : await loginAdmin(password);
      onAuthenticated(result.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تسجيل الدخول حالياً.');
    } finally {
      setLoading(false);
    }
  }

  async function handleRequestResetCode(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);

    if (!recoveryEmail.trim()) {
      setError('يرجى إدخال بريد Gmail المرتبط بلوحة التحكم.');
      return;
    }

    setLoading(true);
    try {
      const res = await requestPasswordResetEmail(recoveryEmail.trim());
      setInfoMessage(res.message);
      setMode('forgot_verify');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إرسال رمز التحقق عبر Gmail.');
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmReset(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);

    if (!/^\d{6}$/.test(resetCode.trim())) {
      setError('يرجى إدخال رمز التحقق المكون من 6 أرقام المرسل إلى بريدك.');
      return;
    }
    if (password.trim().length < 6) {
      setError('يرجى إدخال كلمة مرور جديدة لا تقل عن 6 أحرف.');
      return;
    }
    if (password !== confirmPassword) {
      setError('كلمتا المرور غير متطابقتين.');
      return;
    }

    setLoading(true);
    try {
      const result = await confirmPasswordReset(resetCode.trim(), password);
      onAuthenticated(result.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تحديث كلمة المرور حالياً.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 grid grid-cols-1 lg:grid-cols-12 items-stretch">
      {/* Form Column */}
      <div className="lg:col-span-5 flex flex-col justify-between bg-white border-l border-slate-200 px-6 py-10 sm:px-12 lg:px-14">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-emerald-900 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <p className="text-base font-bold text-slate-900 leading-tight">
                مكتب النائب علا الناشي
              </p>
              <p className="text-xs text-slate-500 mt-0.5">نظام إدارة الاستعلامات والواتساب</p>
            </div>
          </div>
        </div>

        <div className="my-auto py-10 max-w-md w-full mx-auto">
          {(mode === 'forgot_request' || mode === 'forgot_verify') && (
            <button
              type="button"
              onClick={() => switchMode('login')}
              className="mb-5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
            >
              <ArrowRight className="w-3.5 h-3.5" />
              <span>العودة لتسجيل الدخول</span>
            </button>
          )}

          <p className="text-xs font-medium text-emerald-800 mb-2">
            {mode === 'setup'
              ? 'تهيئة كلمة المرور وبريد الاسترداد'
              : mode === 'forgot_request' || mode === 'forgot_verify'
                ? 'استعادة كلمة المرور عبر Gmail'
                : 'دخول الإدارة المصرح لها'}
          </p>

          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight [text-wrap:balance]">
            {mode === 'setup'
              ? 'تعيين كلمة مرور جديدة وربط Gmail'
              : mode === 'forgot_request'
                ? 'إرسال رمز فتح وتحديث كلمة المرور'
                : mode === 'forgot_verify'
                  ? 'أدخل رمز Gmail وكلمة المرور الجديدة'
                  : 'تسجيل الدخول إلى لوحة التحكم'}
          </h1>

          <p className="text-sm text-slate-600 mt-3 leading-relaxed">
            {mode === 'setup'
              ? 'عيّن كلمة مرور جديدة الآن لحماية لوحة التحكم، واربط بريد Gmail الخاص بك لتتمكن من استعادة الرمز عبر البريد في أي وقت.'
              : mode === 'forgot_request'
                ? authState.maskedRecoveryEmail
                  ? `أدخل بريد Gmail المرتبط (${authState.maskedRecoveryEmail}) لإرسال رمز تحقق من 6 أرقام لفتح اللوحة وتحديث كلمة المرور.`
                  : 'أدخل بريد Gmail المرتبط بلوحة التحكم لإرسال رمز تحقق من 6 أرقام لفتح اللوحة وتحديث كلمة المرور.'
                : mode === 'forgot_verify'
                  ? 'أدخل رمز التحقق المرسل إلى بريد Gmail واكتب كلمة المرور الجديدة لتحديثها وفتح لوحة التحكم مباشرة.'
                  : 'أدخل كلمة مرور الإدارة للتحكم في ربط الواتساب، توجيهات المكتب، وإعدادات البحث في قاعدة البيانات.'}
          </p>

          {/* MODE: LOGIN OR FIRST-RUN SETUP */}
          {(mode === 'login' || mode === 'setup') && (
            <form onSubmit={handleLoginOrSetup} className="mt-7 space-y-5">
              <div>
                <label
                  htmlFor="admin-password"
                  className="block text-sm font-medium text-slate-800 mb-2"
                >
                  {mode === 'setup' ? 'كلمة المرور الجديدة' : 'كلمة مرور الإدارة'}
                </label>
                <div className="relative">
                  <input
                    id="admin-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="أدخل كلمة المرور"
                    className="w-full h-11 rounded-lg border border-slate-300 bg-white pr-10 pl-11 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15 transition-colors"
                    disabled={loading}
                  />
                  <Lock className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                    className="absolute left-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-md text-slate-500 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {mode === 'setup' && (
                <>
                  <div>
                    <label
                      htmlFor="confirm-password"
                      className="block text-sm font-medium text-slate-800 mb-2"
                    >
                      تأكيد كلمة المرور الجديدة
                    </label>
                    <input
                      id="confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="أعد كتابة كلمة المرور"
                      className="w-full h-11 rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15 transition-colors"
                      disabled={loading}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="setup-recovery-email"
                      className="block text-sm font-medium text-slate-800 mb-2"
                    >
                      بريد Gmail للاسترداد عند نسيان الرمز
                    </label>
                    <div className="relative">
                      <input
                        id="setup-recovery-email"
                        type="email"
                        dir="ltr"
                        autoComplete="email"
                        value={recoveryEmail}
                        onChange={(e) => setRecoveryEmail(e.target.value)}
                        placeholder="example@gmail.com"
                        className="w-full h-11 rounded-lg border border-slate-300 bg-white pr-10 pl-3.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15 transition-colors"
                        disabled={loading}
                      />
                      <Mail className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                  </div>
                </>
              )}

              {error && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                >
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full h-11 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-900 focus-visible:ring-offset-2"
              >
                {loading
                  ? 'جاري التحقق...'
                  : mode === 'setup'
                    ? 'حفظ كلمة المرور والدخول'
                    : 'دخول إلى لوحة التحكم'}
              </button>

              {mode === 'login' && !authState.envPasswordActive && (
                <div className="pt-2 text-center">
                  <button
                    type="button"
                    onClick={() => switchMode('forgot_request')}
                    className="text-sm font-medium text-emerald-800 hover:text-emerald-950 underline underline-offset-4 cursor-pointer"
                  >
                    نسيت كلمة المرور؟ إرسال رمز الاستعادة إلى Gmail
                  </button>
                </div>
              )}
            </form>
          )}

          {/* MODE: FORGOT PASSWORD — STEP 1 (REQUEST CODE VIA GMAIL) */}
          {mode === 'forgot_request' && (
            <form onSubmit={handleRequestResetCode} className="mt-7 space-y-5">
              <div>
                <label
                  htmlFor="forgot-email"
                  className="block text-sm font-medium text-slate-800 mb-2"
                >
                  بريد Gmail المرتبط باللوحة
                </label>
                <div className="relative">
                  <input
                    id="forgot-email"
                    type="email"
                    dir="ltr"
                    autoComplete="email"
                    value={recoveryEmail}
                    onChange={(e) => setRecoveryEmail(e.target.value)}
                    placeholder="example@gmail.com"
                    className="w-full h-11 rounded-lg border border-slate-300 bg-white pr-10 pl-3.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                    disabled={loading}
                  />
                  <Mail className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              {!authState.gmailConfigured && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 leading-relaxed">
                  ملاحظة: لتفعيل إرسال رسائل Gmail التلقائية، تأكد من إضافة{' '}
                  <span className="font-mono font-semibold">GMAIL_USER</span> و{' '}
                  <span className="font-mono font-semibold">GMAIL_APP_PASSWORD</span> في إعدادات
                  الأسرار (Settings &gt; Secrets).
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                >
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full h-11 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                {loading ? 'جاري الإرسال إلى Gmail...' : 'إرسال رمز التحقق إلى البريد'}
              </button>
            </form>
          )}

          {/* MODE: FORGOT PASSWORD — STEP 2 (VERIFY CODE & UPDATE PASSWORD) */}
          {mode === 'forgot_verify' && (
            <form onSubmit={handleConfirmReset} className="mt-7 space-y-4">
              {infoMessage && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
                  {infoMessage}
                </div>
              )}

              <div>
                <label
                  htmlFor="reset-code"
                  className="block text-sm font-medium text-slate-800 mb-1.5"
                >
                  رمز التحقق المرسل إلى Gmail (6 أرقام)
                </label>
                <div className="relative">
                  <input
                    id="reset-code"
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    maxLength={6}
                    value={resetCode}
                    onChange={(e) => setResetCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                    className="w-full h-11 rounded-lg border border-slate-300 bg-white pr-10 pl-3.5 text-base font-mono tracking-widest text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                    disabled={loading}
                  />
                  <KeyRound className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              <div>
                <label
                  htmlFor="new-reset-password"
                  className="block text-sm font-medium text-slate-800 mb-1.5"
                >
                  كلمة المرور الجديدة
                </label>
                <input
                  id="new-reset-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="6 أحرف على الأقل"
                  className="w-full h-11 rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                  disabled={loading}
                />
              </div>

              <div>
                <label
                  htmlFor="confirm-reset-password"
                  className="block text-sm font-medium text-slate-800 mb-1.5"
                >
                  تأكيد كلمة المرور الجديدة
                </label>
                <input
                  id="confirm-reset-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="أعد كتابة كلمة المرور الجديدة"
                  className="w-full h-11 rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                  disabled={loading}
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                >
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full h-11 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                {loading ? 'جاري التحقق والتحديث...' : 'فتح اللوحة وتحديث كلمة المرور'}
              </button>
            </form>
          )}
        </div>

        <div className="pt-6 border-t border-slate-200 text-xs text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>الناصرية — حي الشموخ، مقابل مجمع تينا السكني</span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">الدوام: 8:00 صباحاً – 12:00 ظهراً</span>
        </div>
      </div>

      {/* Institutional Architectural Visual Panel */}
      <div className="hidden lg:block lg:col-span-7 relative bg-slate-900 overflow-hidden">
        {!imageError ? (
          <img
            src={OFFICE_IMAGE_URL}
            alt="قاعة استقبال مكتب النائب علا الناشي في الناصرية"
            referrerPolicy="no-referrer"
            onError={() => setImageError(true)}
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="w-full h-full bg-gradient-to-br from-slate-900 via-slate-800 to-emerald-950 flex items-center justify-center">
            <ShieldCheck className="w-24 h-24 text-emerald-500/30" />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-950/45 to-slate-950/20" />

        <div className="absolute inset-x-0 bottom-0 p-12 text-white">
          <div className="max-w-xl">
            <p className="text-xs font-medium text-emerald-300 tracking-wide mb-3">
              محافظة ذي قار · مكتب الناصرية الرسمي
            </p>
            <h2 className="text-3xl font-bold leading-snug [text-wrap:balance]">
              إدارة استعلامات المواطنين والرد الفوري عبر واتساب
            </h2>
            <p className="text-sm text-slate-200 mt-3 leading-relaxed">
              منصة إدارية موحدة للرد باللهجة العراقية الدارجة على المحادثات الخاصة، ومتابعة حالة
              المعاملات من سجل Supabase مع استعادة كلمة المرور عبر بريد Gmail المرتبط.
            </p>

            <div className="mt-8 pt-6 border-t border-white/15 grid grid-cols-3 gap-6">
              <div>
                <p className="text-xs text-slate-300">نطاق الرد</p>
                <p className="text-sm font-semibold text-white mt-1">المحادثات الخاصة فقط</p>
              </div>
              <div>
                <p className="text-xs text-slate-300">التدخل اليدوي</p>
                <p className="text-sm font-semibold text-white mt-1 tabular-nums">إيقاف 5 دقائق تلقائياً</p>
              </div>
              <div>
                <p className="text-xs text-slate-300">الاسترداد الآمن</p>
                <p className="text-sm font-semibold text-white mt-1">رمز تحقق عبر Gmail</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
