import { useMemo, useState } from 'react';
import { CheckCircle2, Mic, Search, XCircle } from 'lucide-react';
import type { ActivityLogEntry, BotRuntimeStatus } from '../types';

interface ActivitySectionProps {
  activity: ActivityLogEntry[];
  envStatus: BotRuntimeStatus['envStatus'];
}

type OutcomeFilter = 'all' | ActivityLogEntry['outcome'];

function getOutcomeLabel(outcome: ActivityLogEntry['outcome']): {
  label: string;
  toneClass: string;
} {
  switch (outcome) {
    case 'replied':
      return { label: 'تم الرد', toneClass: 'text-emerald-700' };
    case 'paused_manual_staff':
      return { label: 'تدخل يدوي (30 ثانية)', toneClass: 'text-amber-700' };
    case 'bot_disabled':
      return { label: 'البوت متوقف', toneClass: 'text-slate-600' };
    case 'ignored_first_greeting':
      return { label: 'بانتظار الرسالة الثانية', toneClass: 'text-slate-500' };
    case 'error':
      return { label: 'خطأ في المعالجة', toneClass: 'text-red-700' };
  }
}

function formatTimeArabic(iso: string): string {
  try {
    return new Intl.DateTimeFormat('ar-IQ', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function ActivitySection({ activity, envStatus }: ActivitySectionProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<OutcomeFilter>('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return activity.filter((entry) => {
      if (filter !== 'all' && entry.outcome !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        entry.senderName.toLowerCase().includes(q) ||
        entry.maskedPhone.toLowerCase().includes(q) ||
        entry.citizenMessage.toLowerCase().includes(q) ||
        entry.botReply.toLowerCase().includes(q)
      );
    });
  }, [activity, filter, query]);

  const envItems = [
    {
      name: 'GEMINI_API_KEY',
      description: 'مفتاح الذكاء الاصطناعي لصياغة الردود باللهجة العراقية',
      ready: envStatus.geminiConfigured,
    },
    {
      name: 'Google Sheets (CSV Read-Only)',
      description: 'قراءة أوراق المعاملات والمقابلات والاستعلامات مباشرة بدون تعديل',
      ready: envStatus.googleSheetsConfigured,
    },
    {
      name: 'ADMIN_PASSWORD',
      description: 'كلمة مرور الإدارة من متغيرات البيئة للنشر السحابي',
      ready: envStatus.adminPasswordConfigured,
    },
    {
      name: 'GMAIL_USER / GMAIL_APP_PASSWORD',
      description: 'إرسال رمز استعادة كلمة المرور عبر بريد Gmail عند نسيانها',
      ready: envStatus.gmailConfigured,
    },
  ];

  return (
    <div className="space-y-8">
      {/* Recent Private Chat Activity Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900">سجل محادثات الخاص الأخيرة</h2>
            <p className="text-xs text-slate-500 mt-1">
              يعرض آخر 100 حركة في الذاكرة الحالية للخادم دون إنشاء جداول إضافية.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="بحث بالاسم أو النص..."
                className="h-9 w-full sm:w-56 rounded-lg border border-slate-300 bg-white pr-9 pl-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  { id: 'all', label: 'الكل' },
                  { id: 'replied', label: 'تم الرد' },
                  { id: 'paused_manual_staff', label: 'تدخل موظف' },
                  { id: 'error', label: 'أخطاء' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    filter === tab.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            {activity.length === 0
              ? 'لم تصل رسائل خاصة بعد منذ تشغيل الخادم. عند ربط الواتساب واستقبال أول رسالة ستظهر هنا فوراً.'
              : 'لا توجد نتائج مطابقة لعبارة البحث أو التصفية المحددة.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-600">
                <tr>
                  <th className="py-3 px-4 font-semibold whitespace-nowrap">الوقت</th>
                  <th className="py-3 px-4 font-semibold whitespace-nowrap">المراجع</th>
                  <th className="py-3 px-4 font-semibold">رسالة المواطن</th>
                  <th className="py-3 px-4 font-semibold">الرد / الملاحظة</th>
                  <th className="py-3 px-4 font-semibold whitespace-nowrap">الحالة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filtered.map((entry) => {
                  const meta = getOutcomeLabel(entry.outcome);
                  return (
                    <tr key={entry.id} className="hover:bg-slate-50/70 align-top">
                      <td className="py-3 px-4 font-mono text-xs text-slate-500 whitespace-nowrap tabular-nums">
                        {formatTimeArabic(entry.timestamp)}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <p className="font-medium text-slate-900">{entry.senderName}</p>
                        <p className="text-xs font-mono text-slate-500 tabular-nums mt-0.5" dir="ltr">
                          {entry.maskedPhone}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-slate-700 max-w-xs">
                        {entry.isVoiceMessage && (
                          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-800 mb-1">
                            <Mic className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              رسالة صوتية (بصمة)
                              {typeof entry.voiceDurationSec === 'number' && entry.voiceDurationSec > 0
                                ? ` · ${entry.voiceDurationSec} ث`
                                : ''}
                            </span>
                          </div>
                        )}
                        <p className="line-clamp-3 leading-relaxed">{entry.citizenMessage}</p>
                      </td>
                      <td className="py-3 px-4 text-slate-700 max-w-sm">
                        <p className="line-clamp-3 leading-relaxed">
                          {entry.botReply || entry.note || '—'}
                        </p>
                        {entry.recordsFound > 0 && (
                          <p className="text-xs text-emerald-700 mt-1 tabular-nums">
                            طابق {entry.recordsFound} طلب من Google Sheets
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span className={`text-xs font-semibold ${meta.toneClass}`}>
                          {meta.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Cloud Deployment Readiness (Render / Koyeb) */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-lg font-bold text-slate-900">جاهزية متغيرات البيئة والنشر السحابي</h2>
          <p className="text-sm text-slate-600 mt-1">
            التحقق المباشر من المتغيرات المطلوبة لتشغيل المشروع بشكل مستمر على Render أو Koyeb.
          </p>
        </div>

        <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
          {envItems.map((item) => (
            <div
              key={item.name}
              className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white"
            >
              <div>
                <p className="text-sm font-mono font-semibold text-slate-900" dir="ltr">
                  {item.name}
                </p>
                <p className="text-xs text-slate-500 mt-0.5">{item.description}</p>
              </div>
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold shrink-0">
                {item.ready ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                    <span className="text-emerald-700">مضبوط على الخادم</span>
                  </>
                ) : (
                  <>
                    <XCircle className="w-4 h-4 text-amber-700" />
                    <span className="text-amber-700">غير مضبوط بعد</span>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
