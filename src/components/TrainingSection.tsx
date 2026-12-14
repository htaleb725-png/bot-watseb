import { useEffect, useState, type FormEvent } from 'react';
import { Download, Plus, Save, Send, Trash2 } from 'lucide-react';
import { ApiError } from '../lib/api';
import type {
  AppConfig,
  MpPresenceStatus,
  SimulationResponse,
  TrainingDirective,
} from '../types';

interface TrainingSectionProps {
  config: AppConfig;
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onSimulate: (payload: { message: string; phone?: string }) => Promise<SimulationResponse>;
}

const PRESENCE_OPTIONS: Array<{
  value: MpPresenceStatus;
  label: string;
  defaultNote: string;
}> = [
  {
    value: 'absent',
    label: 'غير متواجدة حالياً',
    defaultNote:
      'الست النائب علا الناشي غير متواجدة في المكتب حالياً، والمكتب مفتوح لاستقبال معاملات واستفسارات المواطنين خلال أوقات الدوام الرسمي.',
  },
  {
    value: 'present',
    label: 'متواجدة في المكتب',
    defaultNote:
      'الست النائب علا الناشي متواجدة في مكتب الناصرية خلال أوقات الدوام الرسمي من 8 صباحاً حتى 12 ظهراً.',
  },
  {
    value: 'baghdad',
    label: 'في بغداد (جلسات البرلمان)',
    defaultNote:
      'الست النائب علا الناشي متواجدة حالياً في بغداد لالتزامات وجلسات مجلس النواب، وكادر مكتب الناصرية مستمر باستلام طلبات المواطنين.',
  },
  {
    value: 'delegated',
    label: 'الاستقبال عبر كادر المكتب',
    defaultNote:
      'الست النائب علا الناشي غير متواجدة حالياً، ومدير المكتب والكادر الإداري يستقبلون المراجعين والطلبات بالنيابة عنها.',
  },
];

export function TrainingSection({ config, onSaveConfig, onSimulate }: TrainingSectionProps) {
  const [officeName, setOfficeName] = useState(config.officeInfo.officeName);
  const [address, setAddress] = useState(config.officeInfo.address);
  const [workingHours, setWorkingHours] = useState(config.officeInfo.workingHours);
  const [presenceStatus, setPresenceStatus] = useState<MpPresenceStatus>(
    config.officeInfo.mpPresenceStatus
  );
  const [presenceNote, setPresenceNote] = useState(config.officeInfo.mpPresenceNote);
  const [customInstructions, setCustomInstructions] = useState(config.customInstructions);
  const [directives, setDirectives] = useState<TrainingDirective[]>(config.directives);

  const [newDirTitle, setNewDirTitle] = useState('');
  const [newDirContent, setNewDirContent] = useState('');
  const [saving, setSaving] = useState(false);

  // Live Reply Simulator state
  const [simMessage, setSimMessage] = useState(
    'السلام عليكم، بلا زحمة الست النائب موجودة اليوم بالمكتب؟ وأريد أسأل عن معاملتي'
  );
  const [simPhone, setSimPhone] = useState('');
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<SimulationResponse | null>(null);

  useEffect(() => {
    setOfficeName(config.officeInfo.officeName);
    setAddress(config.officeInfo.address);
    setWorkingHours(config.officeInfo.workingHours);
    setPresenceStatus(config.officeInfo.mpPresenceStatus);
    setPresenceNote(config.officeInfo.mpPresenceNote);
    setCustomInstructions(config.customInstructions);
    setDirectives(config.directives);
  }, [config]);

  function handleSelectPresence(value: MpPresenceStatus) {
    setPresenceStatus(value);
    const match = PRESENCE_OPTIONS.find((o) => o.value === value);
    if (match) {
      setPresenceNote(match.defaultNote);
    }
  }

  function handleAddDirective() {
    const title = newDirTitle.trim();
    const content = newDirContent.trim();
    if (!title || !content) return;

    const item: TrainingDirective = {
      id: `dir-${Date.now()}`,
      title,
      content,
      enabled: true,
      updatedAt: new Date().toISOString(),
    };
    setDirectives((prev) => [item, ...prev]);
    setNewDirTitle('');
    setNewDirContent('');
  }

  function handleToggleDirective(id: string) {
    setDirectives((prev) =>
      prev.map((d) => (d.id === id ? { ...d, enabled: !d.enabled } : d))
    );
  }

  function handleDeleteDirective(id: string) {
    setDirectives((prev) => prev.filter((d) => d.id !== id));
  }

  async function handleSaveAll(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await onSaveConfig({
        officeInfo: {
          officeName: officeName.trim() || 'مكتب النائب علا الناشي في الناصرية',
          address: address.trim(),
          workingHours: workingHours.trim(),
          mpPresenceStatus: presenceStatus,
          mpPresenceNote: presenceNote.trim(),
        },
        customInstructions,
        directives,
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleRunSimulation(e: FormEvent) {
    e.preventDefault();
    if (!simMessage.trim()) return;
    setSimLoading(true);
    setSimError(null);
    try {
      const res = await onSimulate({
        message: simMessage.trim(),
        phone: simPhone.trim() || undefined,
      });
      setSimResult(res);
    } catch (err) {
      setSimError(err instanceof ApiError ? err.message : 'تعذر تجربة الرد حالياً.');
    } finally {
      setSimLoading(false);
    }
  }

  return (
    <div className="space-y-8">
      <form onSubmit={handleSaveAll} className="space-y-8">
        {/* MP Presence Immediate Control */}
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                حالة تواجد الست النائب علا الناشي الآن
              </h2>
              <p className="text-sm text-slate-600 mt-1">
                أي تعديل تحفظه هنا ينعكس فوراً على ردود المكتب للمواطنين في الواتساب.
              </p>
            </div>
            <button
              type="submit"
              disabled={saving}
              className="h-10 px-5 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Save className="w-4 h-4" />
              <span>{saving ? 'جاري الحفظ...' : 'حفظ التعديلات فوراً'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 p-1 bg-slate-100 rounded-lg">
            {PRESENCE_OPTIONS.map((option) => {
              const active = presenceStatus === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => handleSelectPresence(option.value)}
                  className={`h-10 px-3 rounded-md text-xs sm:text-sm font-medium transition-colors cursor-pointer whitespace-nowrap truncate ${
                    active
                      ? 'bg-white text-emerald-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <div>
            <label
              htmlFor="presence-note"
              className="block text-sm font-medium text-slate-800 mb-2"
            >
              الصيغة الإرشادية لحالة التواجد (يعتمدها مكتب الناصرية في ردوده)
            </label>
            <textarea
              id="presence-note"
              rows={2}
              value={presenceNote}
              onChange={(e) => setPresenceNote(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 leading-relaxed focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
            <div>
              <label htmlFor="office-name" className="block text-xs font-medium text-slate-700 mb-1.5">
                اسم المكتب
              </label>
              <input
                id="office-name"
                type="text"
                value={officeName}
                onChange={(e) => setOfficeName(e.target.value)}
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>
            <div>
              <label htmlFor="office-address" className="block text-xs font-medium text-slate-700 mb-1.5">
                عنوان المكتب
              </label>
              <input
                id="office-address"
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>
            <div>
              <label htmlFor="office-hours" className="block text-xs font-medium text-slate-700 mb-1.5">
                أوقات الدوام الرسمي
              </label>
              <input
                id="office-hours"
                type="text"
                value={workingHours}
                onChange={(e) => setWorkingHours(e.target.value)}
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>
          </div>
        </section>

        {/* Direct Administrative Instructions & Rules */}
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
          <div>
            <h2 className="text-lg font-bold text-slate-900">التدريب والأوامر الإدارية الفورية</h2>
            <p className="text-sm text-slate-600 mt-1">
              اكتب هنا أي توجيهات إدارية جديدة أو استثناءات مؤقتة ليلتزم بها البوت فوراً بلهجة
              عراقية محترمة دون أن يذكر أبداً أنه ذكاء اصطناعي.
            </p>
          </div>

          <div>
            <label
              htmlFor="custom-instructions"
              className="block text-sm font-medium text-slate-800 mb-2"
            >
              التعليمات العامة الدائمة
            </label>
            <textarea
              id="custom-instructions"
              rows={4}
              value={customInstructions}
              onChange={(e) => setCustomInstructions(e.target.value)}
              placeholder="مثال: أبلغ المراجعين بأن استقبال معاملات الرعاية الاجتماعية مفتوح يومي الأحد والثلاثاء فقط..."
              className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 leading-relaxed focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          {/* Add New Pinned Directive */}
          <div className="pt-5 border-t border-slate-200 space-y-4">
            <h3 className="text-sm font-bold text-slate-900">إضافة أمر أو توجيه إداري جديد</h3>
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <div className="md:col-span-4">
                <input
                  type="text"
                  value={newDirTitle}
                  onChange={(e) => setNewDirTitle(e.target.value)}
                  placeholder="عنوان التوجيه (مثلاً: عطلة رسمية)"
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                />
              </div>
              <div className="md:col-span-6">
                <input
                  type="text"
                  value={newDirContent}
                  onChange={(e) => setNewDirContent(e.target.value)}
                  placeholder="نص الأمر للبوت (مثلاً: المكتب مغلق غداً بسبب العطلة الرسمية)"
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                />
              </div>
              <div className="md:col-span-2">
                <button
                  type="button"
                  onClick={handleAddDirective}
                  disabled={!newDirTitle.trim() || !newDirContent.trim()}
                  className="w-full h-10 px-3 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-slate-900 text-sm font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-4 h-4" />
                  <span>إضافة</span>
                </button>
              </div>
            </div>

            {directives.length > 0 && (
              <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
                {directives.map((dir) => (
                  <div
                    key={dir.id}
                    className={`p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-4 ${
                      dir.enabled ? 'bg-white' : 'bg-slate-50/80'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-sm">
                        <span
                          className={`font-semibold ${
                            dir.enabled ? 'text-slate-900' : 'text-slate-400 line-through'
                          }`}
                        >
                          {dir.title}
                        </span>
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span
                          className={`text-xs font-medium ${
                            dir.enabled ? 'text-emerald-700' : 'text-slate-500'
                          }`}
                        >
                          {dir.enabled ? 'مفعّل' : 'متوقف'}
                        </span>
                      </div>
                      <p className="text-sm text-slate-600 leading-relaxed">{dir.content}</p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleToggleDirective(dir.id)}
                        className="h-8 px-3 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 cursor-pointer whitespace-nowrap"
                      >
                        {dir.enabled ? 'تعطيل' : 'تفعيل'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteDirective(dir.id)}
                        aria-label={`حذف توجيه ${dir.title}`}
                        className="h-8 w-8 rounded-md border border-slate-200 hover:border-red-200 hover:bg-red-50 text-slate-500 hover:text-red-700 flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between pt-4 border-t border-slate-200">
            <p className="text-xs text-slate-500">
              تُحفظ الإعدادات تلقائياً في ملف الخادم المحلي بدون الحاجة لإنشاء جداول SQL.
            </p>
            <button
              type="submit"
              disabled={saving}
              className="h-10 px-5 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Save className="w-4 h-4" />
              <span>{saving ? 'جاري الحفظ...' : 'حفظ أوامر التدريب'}</span>
            </button>
          </div>
        </section>
      </form>

      {/* Live Iraqi Dialect Reply Simulator */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-lg font-bold text-slate-900">اختبار رد مكتب الناصرية مباشرة</h2>
          <p className="text-sm text-slate-600 mt-1">
            جرّب كتابة رسالة كمواطن (باسمه أو رقم هاتفه أو رقمه التعريفي ONA) للتأكد من التزام الرد
            باللهجة العراقية وتوجيهاتك المحفوظة ونتائج البحث من Google Sheets.
          </p>
        </div>

        <form onSubmit={handleRunSimulation} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
            <div className="md:col-span-8">
              <label htmlFor="sim-message" className="block text-xs font-medium text-slate-700 mb-1.5">
                رسالة المواطن التجريبية
              </label>
              <input
                id="sim-message"
                type="text"
                value={simMessage}
                onChange={(e) => setSimMessage(e.target.value)}
                placeholder="اكتب سؤال مواطن هنا..."
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>
            <div className="md:col-span-4">
              <label htmlFor="sim-phone" className="block text-xs font-medium text-slate-700 mb-1.5">
                رقم هاتف تجريبي للبحث (اختياري)
              </label>
              <input
                id="sim-phone"
                type="text"
                dir="ltr"
                value={simPhone}
                onChange={(e) => setSimPhone(e.target.value)}
                placeholder="07801234567"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={simLoading || !simMessage.trim()}
            className="h-10 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Send className="w-4 h-4" />
            <span>{simLoading ? 'جاري توليد الرد...' : 'تجربة الرد الآن'}</span>
          </button>
        </form>

        {simError && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {simError}
          </div>
        )}

        {simResult && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-5 space-y-3">
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
              <span className="font-semibold text-slate-800">الرد المقترح للمواطن</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                نتائج قاعدة البيانات المطابقة: {simResult.recordsFound}
              </span>
            </div>
            <p className="text-sm text-slate-900 whitespace-pre-line leading-relaxed">
              {simResult.reply}
            </p>
            {simResult.cardImageDataUrl && (
              <div className="pt-4 border-t border-slate-200 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-slate-700">
                    صورة البطاقة الرقمية (PNG) التي ستُرسل مباشرة داخل واتساب
                  </span>
                  <a
                    href={simResult.cardImageDataUrl}
                    download="بطاقة-طلب-مكتب-النائب-علا-الناشي.png"
                    className="h-9 px-3.5 rounded-lg bg-emerald-900 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>تنزيل الصورة (PNG)</span>
                  </a>
                </div>
                <img
                  src={simResult.cardImageDataUrl}
                  alt="معاينة صورة البطاقة الرقمية المرسلة عبر واتساب"
                  className="w-full max-w-md rounded-xl border border-slate-200 shadow-xs bg-white"
                />
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
