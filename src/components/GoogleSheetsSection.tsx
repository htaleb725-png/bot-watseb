import { useEffect, useState, type FormEvent } from 'react';
import {
  FileSpreadsheet,
  Plus,
  RefreshCw,
  Save,
  Search,
  Shield,
  Trash2,
} from 'lucide-react';
import { ApiError } from '../lib/api';
import type {
  AppConfig,
  ExtraSheetConfig,
  GoogleSheetsConfig,
  SheetsIndexStatus,
  SheetsTestResponse,
} from '../types';

interface GoogleSheetsSectionProps {
  config: AppConfig;
  sheetsIndex: SheetsIndexStatus;
  onSaveSheets: (sheetsConfig: GoogleSheetsConfig) => Promise<void>;
  onTestSheets: (payload: {
    config: GoogleSheetsConfig;
    queryName?: string;
    queryPhone?: string;
    queryCitizenId?: string;
  }) => Promise<SheetsTestResponse>;
  onRefreshCache: () => Promise<void>;
}

export function GoogleSheetsSection({
  config,
  sheetsIndex,
  onSaveSheets,
  onTestSheets,
  onRefreshCache,
}: GoogleSheetsSectionProps) {
  const [sheets, setSheets] = useState<GoogleSheetsConfig>(config.googleSheets);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Add Extra Sheet form state
  const [newSheetName, setNewSheetName] = useState('');
  const [newSectionLabel, setNewSectionLabel] = useState('');
  const [newNameCol, setNewNameCol] = useState('الاسم الكامل');
  const [newIdCol, setNewIdCol] = useState('الرقم التعريفي للمواطن');
  const [newPhoneCol, setNewPhoneCol] = useState('رقم الهاتف');
  const [newDisplayColsText, setNewDisplayColsText] = useState(
    'نوع المساعدة, حالة الطلب, حالة الاستلام'
  );

  // Live Citizen Search Tester state
  const [queryName, setQueryName] = useState('');
  const [queryPhone, setQueryPhone] = useState('');
  const [queryCitizenId, setQueryCitizenId] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SheetsTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setSheets(config.googleSheets);
  }, [config.googleSheets]);

  function handleAddExtraSheet() {
    const sheetName = newSheetName.trim();
    if (!sheetName) return;

    const displayColumns = newDisplayColsText
      .split(/[,،\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((col) => {
        const [header, label] = col.split(':').map((p) => p.trim());
        return {
          header: header || col,
          label: label || header || col,
        };
      });

    const item: ExtraSheetConfig = {
      id: `sheet-${Date.now()}`,
      sheetName,
      sectionLabel: newSectionLabel.trim() || sheetName,
      enabled: true,
      nameColumn: newNameCol.trim() || 'الاسم الكامل',
      citizenIdColumn: newIdCol.trim() || 'الرقم التعريفي للمواطن',
      phoneColumn: newPhoneCol.trim() || 'رقم الهاتف',
      displayColumns:
        displayColumns.length > 0
          ? displayColumns
          : [{ header: 'الحالة', label: 'الحالة' }],
    };

    setSheets((prev) => ({
      ...prev,
      extraSheets: [...prev.extraSheets, item],
    }));

    setNewSheetName('');
    setNewSectionLabel('');
  }

  function handleToggleExtraSheet(id: string) {
    setSheets((prev) => ({
      ...prev,
      extraSheets: prev.extraSheets.map((s) =>
        s.id === id ? { ...s, enabled: !s.enabled } : s
      ),
    }));
  }

  function handleRemoveExtraSheet(id: string) {
    setSheets((prev) => ({
      ...prev,
      extraSheets: prev.extraSheets.filter((s) => s.id !== id),
    }));
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await onSaveSheets(sheets);
    } finally {
      setSaving(false);
    }
  }

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await onRefreshCache();
    } finally {
      setRefreshing(false);
    }
  }

  async function handleTest(e: FormEvent) {
    e.preventDefault();
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const res = await onTestSheets({
        config: sheets,
        queryName: queryName.trim() || undefined,
        queryPhone: queryPhone.trim() || undefined,
        queryCitizenId: queryCitizenId.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestError(
        err instanceof ApiError ? err.message : 'تعذر قراءة ملف Google Sheets حالياً.'
      );
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="space-y-8">
      {/* Main Google Sheets Read-Only CSV Config */}
      <form
        onSubmit={handleSave}
        className="bg-white border border-slate-200 rounded-xl p-6 space-y-6"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-200">
          <div>
            <h2 className="text-lg font-bold text-slate-900">
              الربط المباشر مع Google Sheets (للقراءة فقط CSV)
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              يقرأ البوت مباشرة عبر رابط <span className="font-mono">gviz/tq?tqx=out:csv</span> دون
              أي كتابة أو تعديل في الشيت حفاظاً على المزامنة مع Supabase.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="h-10 px-3.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
              <span>تحديث البيانات الآن</span>
            </button>
            <button
              type="submit"
              disabled={saving}
              className="h-10 px-5 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Save className="w-4 h-4" />
              <span>{saving ? 'جاري الحفظ...' : 'حفظ إعدادات الشيت'}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 py-2.5 px-3.5 rounded-lg bg-slate-50 border border-slate-200">
          <span className="font-semibold text-slate-900">الفهرسة الفورية بالذاكرة (RAM)</span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">
            إجمالي السجلات المفهرسة: {sheetsIndex.totalRowsIndexed}
          </span>
          <span aria-hidden="true">·</span>
          <span>التحديث التلقائي بالخلفية كل 3 دقائق</span>
          {sheetsIndex.lastSyncedAt && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                آخر مزامنة:{' '}
                {new Intl.DateTimeFormat('ar-IQ', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                }).format(new Date(sheetsIndex.lastSyncedAt))}
              </span>
            </>
          )}
        </div>

        <div>
          <label htmlFor="gs-url" className="block text-sm font-medium text-slate-800 mb-2">
            رابط ملف Google Sheets الخاص بمكتب النائب
          </label>
          <input
            id="gs-url"
            type="url"
            dir="ltr"
            value={sheets.spreadsheetUrl}
            onChange={(e) => setSheets((prev) => ({ ...prev, spreadsheetUrl: e.target.value }))}
            placeholder="https://docs.google.com/spreadsheets/d/..."
            className="w-full h-11 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
          <div>
            <label htmlFor="gs-tx" className="block text-sm font-medium text-slate-800 mb-1.5">
              ورقة الإدارة والمعاملات
            </label>
            <input
              id="gs-tx"
              type="text"
              value={sheets.transactionsSheet}
              onChange={(e) =>
                setSheets((prev) => ({ ...prev, transactionsSheet: e.target.value }))
              }
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
            <p className="text-xs text-slate-500 mt-1.5">
              اسم صاحب الطلب · الرقم التعريفي · الهاتف
            </p>
          </div>

          <div>
            <label htmlFor="gs-iv" className="block text-sm font-medium text-slate-800 mb-1.5">
              ورقة مقابلات النائب
            </label>
            <input
              id="gs-iv"
              type="text"
              value={sheets.interviewsSheet}
              onChange={(e) =>
                setSheets((prev) => ({ ...prev, interviewsSheet: e.target.value }))
              }
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
            <p className="text-xs text-slate-500 mt-1.5">
              اسم المواطن · الرقم التعريفي · الهاتف
            </p>
          </div>

          <div>
            <label htmlFor="gs-inq" className="block text-sm font-medium text-slate-800 mb-1.5">
              ورقة الاستعلامات والمراجعين
            </label>
            <input
              id="gs-inq"
              type="text"
              value={sheets.inquiriesSheet}
              onChange={(e) =>
                setSheets((prev) => ({ ...prev, inquiriesSheet: e.target.value }))
              }
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
            <p className="text-xs text-slate-500 mt-1.5">
              للتحقق من تسجيل الاسم إذا لم يوجد طلب
            </p>
          </div>

          <div>
            <label htmlFor="gs-org" className="block text-sm font-medium text-slate-800 mb-1.5">
              ورقة التنظيم والجماهير
            </label>
            <input
              id="gs-org"
              type="text"
              value={sheets.organizationSheet}
              onChange={(e) =>
                setSheets((prev) => ({ ...prev, organizationSheet: e.target.value }))
              }
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
            <p className="text-xs text-slate-500 mt-1.5">
              مفهرسة بالذاكرة مع حجب التقييم التنظيمي
            </p>
          </div>
        </div>

        {/* Extra Sheets Manager (e.g. الرعاية الاجتماعية) */}
        <div className="pt-6 border-t border-slate-200 space-y-4">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              الأوراق الإضافية (مثل: الرعاية الاجتماعية)
            </h3>
            <p className="text-xs text-slate-600 mt-1">
              يمكنك إضافة أي ورقة جديدة من نفس ملف Google Sheets وتحديد الأعمدة المسموح بعرضها
              للمواطن فقط، ويقوم النظام تلقائياً بحجب أي أعمدة داخلية أو سرية.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-3">
              <label className="block text-xs font-medium text-slate-700 mb-1">
                اسم الورقة في Google Sheets
              </label>
              <input
                type="text"
                value={newSheetName}
                onChange={(e) => setNewSheetName(e.target.value)}
                placeholder="مثلاً: قسم_الرعاية_الاجتماعية"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none"
              />
            </div>
            <div className="md:col-span-3">
              <label className="block text-xs font-medium text-slate-700 mb-1">
                عنوان القسم للمواطن
              </label>
              <input
                type="text"
                value={newSectionLabel}
                onChange={(e) => setNewSectionLabel(e.target.value)}
                placeholder="مثلاً: الرعاية الاجتماعية"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none"
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-xs font-medium text-slate-700 mb-1">
                الأعمدة المسموح عرضها (مفصولة بفاصلة)
              </label>
              <input
                type="text"
                value={newDisplayColsText}
                onChange={(e) => setNewDisplayColsText(e.target.value)}
                placeholder="نوع المساعدة, حالة الطلب, حالة الاستلام"
                className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-800 focus:outline-none"
              />
            </div>
            <div className="md:col-span-2 flex items-end">
              <button
                type="button"
                onClick={handleAddExtraSheet}
                disabled={!newSheetName.trim()}
                className="w-full h-10 px-3 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-slate-900 text-sm font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                <span>إضافة ورقة</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-slate-500 mb-1">عمود الاسم للورقة الجديدة</label>
              <input
                type="text"
                value={newNameCol}
                onChange={(e) => setNewNameCol(e.target.value)}
                className="w-full h-9 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 focus:bg-white focus:border-emerald-800 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">عمود الرقم التعريفي (ONA)</label>
              <input
                type="text"
                value={newIdCol}
                onChange={(e) => setNewIdCol(e.target.value)}
                className="w-full h-9 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 focus:bg-white focus:border-emerald-800 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">عمود الهاتف للورقة الجديدة</label>
              <input
                type="text"
                value={newPhoneCol}
                onChange={(e) => setNewPhoneCol(e.target.value)}
                className="w-full h-9 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 focus:bg-white focus:border-emerald-800 focus:outline-none"
              />
            </div>
          </div>

          {sheets.extraSheets.length > 0 && (
            <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
              {sheets.extraSheets.map((item) => (
                <div
                  key={item.id}
                  className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
                    item.enabled ? 'bg-white' : 'bg-slate-50/70'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 text-sm">
                      <span className="font-semibold text-slate-900">{item.sectionLabel}</span>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span className="text-xs font-mono text-slate-600">{item.sheetName}</span>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span
                        className={`text-xs font-medium ${
                          item.enabled ? 'text-emerald-700' : 'text-slate-500'
                        }`}
                      >
                        {item.enabled ? 'مفعّلة' : 'متوقفة'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500">
                      الأعمدة المعروضة:{' '}
                      {item.displayColumns.map((c) => c.label).join(' · ')}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleToggleExtraSheet(item.id)}
                      className="h-8 px-3 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 cursor-pointer whitespace-nowrap"
                    >
                      {item.enabled ? 'تعطيل' : 'تفعيل'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveExtraSheet(item.id)}
                      aria-label={`حذف ورقة ${item.sheetName}`}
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

        {/* Strict Field Filtering Policy Summary */}
        <div className="pt-5 border-t border-slate-200 flex items-start gap-3 text-sm text-slate-600">
          <Shield className="w-5 h-5 text-emerald-800 shrink-0 mt-0.5" />
          <div className="space-y-1.5">
            <p className="font-semibold text-slate-900">
              فلترة صارمة للبيانات المعروضة وحجب كامل للتفاصيل الداخلية
            </p>
            <p className="text-xs sm:text-sm leading-relaxed">
              يعرض البوت للمواطن فقط العدد الإجمالي للطلبات + حقول المعاملات (الاسم، الوزارة/الجهة،
              نوع الطلب، رقم الصادر وتاريخه إن وُجد، حالة الإنجاز، حالة الاستلام) وحقول المقابلات
              (موضوع المقابلة، الموعد، الحالة). ويحجب نهائياً: المعرف/التزكية، الموظف المسؤول، قرار
              المدير، الهامش، التقييم التنظيمي، حالة الحظر، الأرشفة، وأي ملاحظات داخلية.
            </p>
          </div>
        </div>
      </form>

      {/* Live Citizen Lookup Tester */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900">
              اختبار البحث الذكي في Google Sheets
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              جرّب البحث بالاسم (مع توحيد أ/إ/آ و ى/ي و ة/ه)، أو رقم الهاتف، أو الرقم التعريفي
              (ONA-...)، أو اترك الحقول فارغة لفحص قراءة الأوراق.
            </p>
          </div>
          <FileSpreadsheet className="w-5 h-5 text-slate-400 shrink-0" />
        </div>

        <form onSubmit={handleTest} className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
          <div className="md:col-span-4">
            <label htmlFor="test-name" className="block text-xs font-medium text-slate-700 mb-1.5">
              اسم المواطن (مطابقة جزئية مرنة)
            </label>
            <input
              id="test-name"
              type="text"
              value={queryName}
              onChange={(e) => setQueryName(e.target.value)}
              placeholder="مثال: علي حسين كاظم"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div className="md:col-span-3">
            <label htmlFor="test-id" className="block text-xs font-medium text-slate-700 mb-1.5">
              الرقم التعريفي (ONA-...)
            </label>
            <input
              id="test-id"
              type="text"
              dir="ltr"
              value={queryCitizenId}
              onChange={(e) => setQueryCitizenId(e.target.value)}
              placeholder="ONA-1001"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div className="md:col-span-3">
            <label htmlFor="test-phone" className="block text-xs font-medium text-slate-700 mb-1.5">
              رقم الهاتف (آخر 10 أرقام)
            </label>
            <input
              id="test-phone"
              type="text"
              dir="ltr"
              value={queryPhone}
              onChange={(e) => setQueryPhone(e.target.value)}
              placeholder="07801234567"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div className="md:col-span-2">
            <button
              type="submit"
              disabled={testing}
              className="w-full h-10 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Search className="w-4 h-4" />
              <span>{testing ? 'جاري الفحص...' : 'اختبار البحث'}</span>
            </button>
          </div>
        </form>

        {testError && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {testError}
          </div>
        )}

        {testResult && (
          <div className="space-y-4">
            <div
              className={`rounded-lg border px-4 py-3 text-sm ${
                testResult.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-amber-200 bg-amber-50 text-amber-900'
              }`}
            >
              {testResult.message}
            </div>

            {testResult.bundle.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 space-y-1">
                {testResult.bundle.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </div>
            )}

            {testResult.formattedPreview && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-5 space-y-2">
                <p className="text-xs font-semibold text-slate-500">
                  معاينة البيانات المفلترة التي يعتمدها البوت للرد على المواطن:
                </p>
                <p className="text-sm text-slate-900 whitespace-pre-line leading-relaxed">
                  {testResult.formattedPreview}
                </p>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
