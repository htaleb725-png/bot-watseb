import { useState } from 'react';
import {
  PauseCircle,
  Play,
  Power,
  QrCode,
  RefreshCw,
  Smartphone,
  Unlink,
} from 'lucide-react';
import type { AppConfig, BotRuntimeStatus } from '../types';

interface WhatsAppSectionProps {
  config: AppConfig;
  status: BotRuntimeStatus;
  onToggleBot: (enabled: boolean) => Promise<void>;
  onConnect: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  onResumeChat: (jid: string) => Promise<void>;
}

function getConnectionMeta(state: BotRuntimeStatus['connectionState']): {
  label: string;
  description: string;
  toneClass: string;
} {
  switch (state) {
    case 'connected':
      return {
        label: 'متصل بنجاح',
        description: 'رقم الواتساب مربوط ويعمل في الخلفية لاستقبال رسائل الخاص.',
        toneClass: 'text-emerald-700',
      };
    case 'qr_ready':
      return {
        label: 'بانتظار مسح رمز QR',
        description: 'افتح واتساب من الهاتف ← الأجهزة المرتبطة ← ربط جهاز وامسح الرمز الظاهر.',
        toneClass: 'text-amber-700',
      };
    case 'connecting':
      return {
        label: 'جاري الاتصال وتوليد الجلسة',
        description: 'يتم الآن الاتصال بخوادم واتساب وتجهيز الجلسة أو رمز QR.',
        toneClass: 'text-slate-700',
      };
    case 'logged_out':
      return {
        label: 'تم تسجيل الخروج من الجلسة',
        description: 'تم فصل الجلسة من الهاتف. اضغط على ربط رقم جديد لتوليد رمز QR حديث.',
        toneClass: 'text-red-700',
      };
    default:
      return {
        label: 'غير متصل',
        description: 'اضغط على زر "بدء الربط وتوليد QR" لربط رقم واتساب المكتب.',
        toneClass: 'text-slate-600',
      };
  }
}

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function WhatsAppSection({
  config,
  status,
  onToggleBot,
  onConnect,
  onDisconnect,
  onResumeChat,
}: WhatsAppSectionProps) {
  const [busyAction, setBusyAction] = useState<'toggle' | 'connect' | 'disconnect' | null>(null);
  const [resumingJid, setResumingJid] = useState<string | null>(null);

  const connectionMeta = getConnectionMeta(status.connectionState);

  async function handleToggle() {
    setBusyAction('toggle');
    try {
      await onToggleBot(!config.botEnabled);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConnect() {
    setBusyAction('connect');
    try {
      await onConnect();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnect() {
    setBusyAction('disconnect');
    try {
      await onDisconnect();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResume(jid: string) {
    setResumingJid(jid);
    try {
      await onResumeChat(jid);
    } finally {
      setResumingJid(null);
    }
  }

  return (
    <div className="space-y-8">
      {/* Top Operational Summary Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-white border border-slate-200 rounded-xl p-6">
          <p className="text-xs font-medium text-slate-500">حالة الرد الآلي</p>
          <p
            className={`text-xl font-bold mt-2 ${
              config.botEnabled ? 'text-emerald-800' : 'text-red-700'
            }`}
          >
            {config.botEnabled ? 'يعمل الآن' : 'متوقف مؤقتاً'}
          </p>
          <p className="text-xs text-slate-500 mt-2">
            {config.botEnabled
              ? 'يرد فوراً على رسائل الخاص باللهجة العراقية.'
              : 'لن يرد البوت على أي محادثة حتى إعادة تشغيله.'}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-6">
          <p className="text-xs font-medium text-slate-500">حالة ارتباط واتساب</p>
          <p className={`text-xl font-bold mt-2 ${connectionMeta.toneClass}`}>
            {connectionMeta.label}
          </p>
          <p className="text-xs text-slate-500 mt-2 font-mono tabular-nums" dir="ltr">
            {status.connectedPhone ? `+${status.connectedPhone}` : 'لا يوجد رقم مربوط حالياً'}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-6">
          <p className="text-xs font-medium text-slate-500">محادثات بيد الموظف (إيقاف 5 دقائق)</p>
          <p className="text-xl font-bold text-slate-900 mt-2 tabular-nums">
            {status.pausedChats.length} محادثة
          </p>
          <p className="text-xs text-slate-500 mt-2">
            يتوقف الرد تلقائياً عند إرسال أي رد يدوي من هاتف المكتب.
          </p>
        </div>
      </div>

      {/* Main Control Grid: Bot Switch + WhatsApp QR Linking */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left/Start Control Column */}
        <div className="xl:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-200">
            <div>
              <h2 className="text-lg font-bold text-slate-900">التحكم الفوري بتشغيل البوت</h2>
              <p className="text-sm text-slate-600 mt-1">
                يمكنك تشغيل أو إيقاف الردود التلقائية فوراً دون قطع ارتباط رقم الواتساب.
              </p>
            </div>
            <button
              type="button"
              onClick={handleToggle}
              disabled={busyAction !== null}
              className={`h-11 px-5 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
                config.botEnabled
                  ? 'bg-red-700 hover:bg-red-800 text-white focus-visible:ring-red-700'
                  : 'bg-emerald-900 hover:bg-emerald-800 text-white focus-visible:ring-emerald-900'
              }`}
            >
              <Power className="w-4 h-4" />
              <span>
                {busyAction === 'toggle'
                  ? 'جاري التنفيذ...'
                  : config.botEnabled
                    ? 'إيقاف البوت فوراً'
                    : 'تشغيل البوت الآن'}
              </span>
            </button>
          </div>

          <div className="space-y-4">
            <h3 className="text-base font-semibold text-slate-900">إدارة رقم الواتساب المرتبط</h3>
            <p className="text-sm text-slate-600 leading-relaxed">
              {connectionMeta.description}
            </p>

            {status.connectedPhone && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 px-4 rounded-lg bg-slate-50 border border-slate-200 text-sm">
                <span className="text-slate-500">الرقم المربوط حالياً:</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums" dir="ltr">
                  +{status.connectedPhone}
                </span>
                {status.connectedName && (
                  <>
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    <span className="text-slate-700">{status.connectedName}</span>
                  </>
                )}
              </div>
            )}

            {status.lastError && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                {status.lastError}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-2">
              {status.connectionState !== 'connected' && (
                <button
                  type="button"
                  onClick={handleConnect}
                  disabled={busyAction !== null}
                  className="h-10 px-4 rounded-lg bg-emerald-900 hover:bg-emerald-800 text-white text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
                >
                  <QrCode className="w-4 h-4" />
                  <span>
                    {busyAction === 'connect' ? 'جاري التجهيز...' : 'بدء الربط وتوليد QR'}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={handleDisconnect}
                disabled={busyAction !== null}
                className="h-10 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                <Unlink className="w-4 h-4 text-red-700" />
                <span>
                  {busyAction === 'disconnect'
                    ? 'جاري الفصل وتوليد رمز جديد...'
                    : 'فصل الرقم الحالي وعرض QR جديد'}
                </span>
              </button>
            </div>
          </div>

          <div className="pt-6 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs text-slate-600">
            <div>
              <p className="font-semibold text-slate-900 mb-1">الرد على المحادثات الخاصة فقط</p>
              <p className="leading-relaxed">
                يتجاهل النظام تلقائياً جميع المجموعات والقنوات والحالات، ويرد فقط على رسائل
                المواطنين المباشرة على الخاص.
              </p>
            </div>
            <div>
              <p className="font-semibold text-slate-900 mb-1">احترام تدخل موظف المكتب</p>
              <p className="leading-relaxed">
                عند إرسال أي رد يدوي من هاتف المكتب في محادثة معينة، يتوقف البوت عن تلك المحادثة
                لمدة {config.manualPauseMinutes} دقائق ثم يعود تلقائياً.
              </p>
            </div>
          </div>
        </div>

        {/* Right/End QR Code Display Column */}
        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-xl p-6 flex flex-col items-center text-center">
          <div className="w-full flex items-center justify-between pb-4 border-b border-slate-200 text-right">
            <div>
              <h3 className="text-base font-bold text-slate-900">رمز الربط السريع (QR Code)</h3>
              <p className="text-xs text-slate-500 mt-0.5">يتحدث تلقائياً كل بضع ثوانٍ عند التفعيل</p>
            </div>
            <Smartphone className="w-5 h-5 text-slate-400 shrink-0" />
          </div>

          <div className="my-6 w-full flex items-center justify-center min-h-[280px]">
            {status.connectionState === 'connected' ? (
              <div className="space-y-3 py-6">
                <div className="w-16 h-16 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-center justify-center mx-auto">
                  <Smartphone className="w-8 h-8" />
                </div>
                <p className="text-base font-bold text-emerald-800">الواتساب متصل وجاهز</p>
                <p className="text-sm text-slate-600 max-w-xs mx-auto">
                  الجلسة نشطة حالياً. إذا رغبت بربط رقم آخر للمكتب، اضغط على زر "فصل الرقم الحالي
                  وعرض QR جديد".
                </p>
              </div>
            ) : status.qrDataUrl ? (
              <div className="space-y-4">
                <div className="p-3 bg-white border border-slate-200 rounded-xl inline-block">
                  <img
                    src={status.qrDataUrl}
                    alt="رمز QR لربط واتساب مكتب النائب علا الناشي"
                    className="w-60 h-60 object-contain"
                  />
                </div>
                <p className="text-xs text-slate-600 max-w-xs mx-auto leading-relaxed">
                  افتح واتساب على هاتف المكتب ← القائمة ← الأجهزة المرتبطة ← ربط جهاز ← وجّه الكاميرا
                  نحو الرمز.
                </p>
              </div>
            ) : status.connectionState === 'connecting' ? (
              <div className="space-y-3 py-8">
                <RefreshCw className="w-8 h-8 text-emerald-800 animate-spin mx-auto" />
                <p className="text-sm font-medium text-slate-700">جاري توليد رمز QR...</p>
                <p className="text-xs text-slate-500">قد يستغرق الاتصال الأول من 3 إلى 10 ثوانٍ.</p>
              </div>
            ) : (
              <div className="space-y-3 py-8">
                <div className="w-16 h-16 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center mx-auto">
                  <QrCode className="w-8 h-8" />
                </div>
                <p className="text-sm font-semibold text-slate-800">لا يوجد رمز QR نشط حالياً</p>
                <p className="text-xs text-slate-500 max-w-xs mx-auto">
                  اضغط على زر "بدء الربط وتوليد QR" لإظهار رمز الربط الخاص بمكتب النائب.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Active 5-Minute Manual Staff Override Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              المحادثات المتوقفة مؤقتاً بسبب رد موظف المكتب
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              تعود للعمل الآلي تلقائياً بعد انتهاء مدة 5 دقائق، أو يمكنك استئنافها فوراً من هنا.
            </p>
          </div>
          <PauseCircle className="w-5 h-5 text-slate-400 shrink-0" />
        </div>

        {status.pausedChats.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-slate-500">
            لا توجد محادثات موقوفة يدوياً في هذه اللحظة. جميع محادثات الخاص مفعّلة للاستجابة.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-600">
                <tr>
                  <th className="py-3 px-6 font-semibold">رقم المواطن</th>
                  <th className="py-3 px-6 font-semibold">الوقت المتبقي للاستئناف التلقائي</th>
                  <th className="py-3 px-6 font-semibold text-left">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {status.pausedChats.map((chat) => (
                  <tr key={chat.jid} className="hover:bg-slate-50/70">
                    <td className="py-3 px-6 font-mono text-slate-900 tabular-nums" dir="ltr">
                      {chat.maskedPhone}
                    </td>
                    <td className="py-3 px-6 font-mono font-medium text-amber-800 tabular-nums">
                      {formatCountdown(chat.remainingSeconds)}
                    </td>
                    <td className="py-3 px-6 text-left">
                      <button
                        type="button"
                        onClick={() => handleResume(chat.jid)}
                        disabled={resumingJid === chat.jid}
                        className="h-8 px-3 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-800 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-60"
                      >
                        <Play className="w-3.5 h-3.5 text-emerald-800" />
                        <span>استئناف البوت الآن</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
