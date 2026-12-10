import { useState } from 'react';
import {
  CheckCheck,
  Gauge,
  Layers,
  Mic,
  MicOff,
  Play,
  Power,
  QrCode,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Unlink,
  Zap,
} from 'lucide-react';
import type { AppConfig, BotRuntimeStatus, QueueLoadLevel } from '../types';

interface WhatsAppSectionProps {
  config: AppConfig;
  status: BotRuntimeStatus;
  onToggleBot: (enabled: boolean) => Promise<void>;
  onToggleLiveTestMode: (enabled: boolean) => Promise<void>;
  onToggleVoiceReplies: (enabled: boolean) => Promise<void>;
  onConnect: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  onResumeChat: (jid: string) => Promise<void>;
  onResumeAllChats: () => Promise<void>;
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
        description: 'رقم الواتساب مربوط ويعمل في الخلفية لاستقبال رسائل الخاص بسرعة فورية.',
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

function getQueueLoadMeta(level: QueueLoadLevel): {
  label: string;
  toneClass: string;
  borderClass: string;
} {
  switch (level) {
    case 'high':
      return {
        label: 'ضغط عالٍ (حماية الحظر نشطة)',
        toneClass: 'text-red-700',
        borderClass: 'border-red-200 bg-red-50/40',
      };
    case 'moderate':
      return {
        label: 'ضغط متوسط (طابور نشط)',
        toneClass: 'text-amber-800',
        borderClass: 'border-amber-200 bg-amber-50/40',
      };
    case 'normal':
      return {
        label: 'ضغط طبيعي (جاري المعالجة)',
        toneClass: 'text-emerald-800',
        borderClass: 'border-emerald-200 bg-emerald-50/40',
      };
    default:
      return {
        label: 'هادئ (جاهز لاستقبال 200+ رسالة)',
        toneClass: 'text-slate-900',
        borderClass: 'border-slate-200 bg-white',
      };
  }
}

export function WhatsAppSection({
  config,
  status,
  onToggleBot,
  onToggleLiveTestMode,
  onToggleVoiceReplies,
  onConnect,
  onDisconnect,
  onResumeChat,
  onResumeAllChats,
}: WhatsAppSectionProps) {
  const [busyAction, setBusyAction] = useState<
    'toggle' | 'testMode' | 'voiceReplies' | 'connect' | 'disconnect' | 'resumeAll' | null
  >(null);
  const [resumingJid, setResumingJid] = useState<string | null>(null);

  const connectionMeta = getConnectionMeta(status.connectionState);
  const queueMetrics = status.queue ?? {
    pendingCount: 0,
    activeWorkers: 0,
    maxWorkers: 3,
    totalReplied: 0,
    totalEnqueued: 0,
    instantRamReplied: 0,
    geminiFallbackReplied: 0,
    loadLevel: 'idle' as QueueLoadLevel,
  };
  const loadMeta = getQueueLoadMeta(queueMetrics.loadLevel);

  async function handleToggle() {
    setBusyAction('toggle');
    try {
      await onToggleBot(!config.botEnabled);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleTestMode() {
    setBusyAction('testMode');
    try {
      await onToggleLiveTestMode(!config.liveTestMode);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleVoice() {
    setBusyAction('voiceReplies');
    try {
      await onToggleVoiceReplies(!config.voiceRepliesEnabled);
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

  async function handleResumeAll() {
    setBusyAction('resumeAll');
    try {
      await onResumeAllChats();
    } finally {
      setBusyAction(null);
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
            {config.botEnabled ? 'يعمل الآن (بحث فوري)' : 'متوقف مؤقتاً'}
          </p>
          <p className="text-xs text-slate-500 mt-2 tabular-nums">
            السجلات المفهرسة بالذاكرة: {status.sheetsIndex.totalRowsIndexed} سجل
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
          <p className="text-xs font-medium text-slate-500">وضع الاختبار المباشر</p>
          <p
            className={`text-xl font-bold mt-2 ${
              config.liveTestMode ? 'text-emerald-800' : 'text-slate-900'
            }`}
          >
            {config.liveTestMode
              ? 'مفعّل (لا يتوقف عند رسائلك)'
              : `وضع الدوام (إيقاف ${config.manualPauseSeconds} ثانية)`}
          </p>
          <p className="text-xs text-slate-500 mt-2 tabular-nums">
            المحادثات الموقوفة حالياً: {status.pausedChats.length}
          </p>
        </div>
      </div>

      {/* Live High-Concurrency Queue & Anti-Ban Load Monitor */}
      <div className={`border rounded-xl p-5 ${loadMeta.borderClass}`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200/80">
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              طابور الرسائل الذكي وحماية الضغط العالي (Anti-Ban)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              استقبال فوري بدون إسقاط للرسائل عبر {queueMetrics.maxWorkers} عمال متوازيين مع فاصل إرسال آمن (0.8 – 1.2 ثانية) لحماية الرقم من الحظر.
            </p>
          </div>
          <span className="text-xs font-medium text-slate-600 tabular-nums shrink-0">
            العمال النشطون الآن: {queueMetrics.activeWorkers} / {queueMetrics.maxWorkers}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-4">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
              <Layers className="w-4 h-4" />
            </div>
            <div>
              <p className="text-xs text-slate-500 font-medium">الرسائل في الطابور حالياً</p>
              <p className="text-2xl font-bold text-slate-900 mt-0.5 tabular-nums">
                {queueMetrics.pendingCount}
              </p>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                إجمالي المستلمة: {queueMetrics.totalEnqueued}
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-800 flex items-center justify-center shrink-0">
              <CheckCheck className="w-4 h-4" />
            </div>
            <div>
              <p className="text-xs text-slate-500 font-medium">الرسائل التي تم الرد عليها</p>
              <p className="text-2xl font-bold text-emerald-800 mt-0.5 tabular-nums">
                {queueMetrics.totalReplied}
              </p>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                بحث فوري من الذاكرة (بدون AI): {queueMetrics.instantRamReplied}
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
              <Gauge className="w-4 h-4" />
            </div>
            <div>
              <p className="text-xs text-slate-500 font-medium">حالة الضغط الحالية</p>
              <p className={`text-base font-bold mt-1 ${loadMeta.toneClass}`}>
                {loadMeta.label}
              </p>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                ردود احتياطية عند الذروة: {queueMetrics.geminiFallbackReplied}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Main Control Grid: Bot Switch + Live Test Mode + WhatsApp QR Linking */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-6">
          {/* Master Bot Switch */}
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

          {/* Direct Live Test Mode Control */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-200">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                وضع الاختبار المباشر (عدم إيقاف البوت عند رسائلي)
              </h3>
              <p className="text-sm text-slate-600 mt-1 leading-relaxed">
                {config.liveTestMode
                  ? 'مفعّل حالياً: لن يتوقف البوت عند إرسال رسائل تجريبية من رقمك أو عند ردك اليدوي، ويمكنك تجربته مباشرة حتى على محادثة رقمك نفسه.'
                  : `متوقف (وضع الدوام الفعلي): إذا رد موظف المكتب يدوياً من الهاتف على أي مراجع، يتوقف البوت في محادثة ذلك الشخص لمدة ${config.manualPauseSeconds} ثانية فقط.`}
              </p>
            </div>
            <button
              type="button"
              onClick={handleToggleTestMode}
              disabled={busyAction !== null}
              className={`h-10 px-4 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60 ${
                config.liveTestMode
                  ? 'bg-emerald-900 hover:bg-emerald-800 text-white'
                  : 'border border-slate-300 bg-white hover:bg-slate-50 text-slate-900'
              }`}
            >
              <Zap className="w-4 h-4" />
              <span>
                {busyAction === 'testMode'
                  ? 'جاري التحديث...'
                  : config.liveTestMode
                    ? 'مفعّل · تعطيل لوضع الدوام'
                    : 'تفعيل وضع الاختبار المباشر'}
              </span>
            </button>
          </div>

          {/* Voice Note (PTT) Listening & Reply Toggle */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-200">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                الرد على الرسائل الصوتية (البصمات)
              </h3>
              <p className="text-sm text-slate-600 mt-1 leading-relaxed">
                {config.voiceRepliesEnabled
                  ? 'مفعّل حالياً: يستمع البوت لبصمات المواطنين باللهجة العراقية ويفهم السؤال أو يستخرج الاسم للبحث الفوري في سجل المعاملات.'
                  : 'متوقف حالياً: سيتجاهل البوت الرسائل الصوتية (البصمات) ويكتفي بالرد على الرسائل النصية فقط.'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleToggleVoice}
              disabled={busyAction !== null}
              className={`h-10 px-4 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60 ${
                config.voiceRepliesEnabled
                  ? 'bg-emerald-900 hover:bg-emerald-800 text-white'
                  : 'border border-slate-300 bg-white hover:bg-slate-50 text-slate-900'
              }`}
            >
              {config.voiceRepliesEnabled ? (
                <Mic className="w-4 h-4" />
              ) : (
                <MicOff className="w-4 h-4 text-slate-500" />
              )}
              <span>
                {busyAction === 'voiceReplies'
                  ? 'جاري التحديث...'
                  : config.voiceRepliesEnabled
                    ? 'مفعّل · إيقاف البصمات'
                    : 'تفعيل الرد على البصمات'}
              </span>
            </button>
          </div>

          {/* WhatsApp Number Linking */}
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

      {/* Active 5-Minute Manual Staff Override Table + Instant Resume All */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              المحادثات المتوقفة مؤقتاً بسبب رد موظف المكتب
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              تتوقف فقط عند إيقاف "وضع الاختبار المباشر" وتدخل موظف المكتب يدوياً، وتعود تلقائياً بعد{' '}
              {config.manualPauseSeconds} ثانية.
            </p>
          </div>
          <button
            type="button"
            onClick={handleResumeAll}
            disabled={busyAction !== null}
            className="h-9 px-3.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <RotateCcw className="w-3.5 h-3.5 text-emerald-800" />
            <span>
              {busyAction === 'resumeAll'
                ? 'جاري الإلغاء...'
                : 'إلغاء الإيقاف المؤقت لكل المحادثات'}
            </span>
          </button>
        </div>

        {status.pausedChats.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-slate-500">
            لا توجد محادثات موقوفة حالياً. البوت جاهز للرد الفوري على جميع محادثات الخاص.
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
                        <span>إعادة تفعيل البوت فوراً</span>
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
