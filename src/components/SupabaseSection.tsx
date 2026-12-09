import { useEffect, useState, type FormEvent } from 'react';
import { Database, Save, Search, Shield } from 'lucide-react';
import { ApiError } from '../lib/api';
import type { AppConfig, SupabaseMappingConfig, SupabaseTestResponse } from '../types';

interface SupabaseSectionProps {
  config: AppConfig;
  supabaseEnvConfigured: boolean;
  onSaveMapping: (mapping: SupabaseMappingConfig) => Promise<void>;
  onTestConnection: (payload: {
    mapping: SupabaseMappingConfig;
    testPhone?: string;
    testName?: string;
  }) => Promise<SupabaseTestResponse>;
}

export function SupabaseSection({
  config,
  supabaseEnvConfigured,
  onSaveMapping,
  onTestConnection,
}: SupabaseSectionProps) {
  const [mapping, setMapping] = useState<SupabaseMappingConfig>(config.supabaseMapping);
  const [saving, setSaving] = useState(false);

  const [testPhone, setTestPhone] = useState('');
  const [testName, setTestName] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SupabaseTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setMapping(config.supabaseMapping);
  }, [config.supabaseMapping]);

  function updateField(key: keyof SupabaseMappingConfig, value: string) {
    setMapping((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await onSaveMapping(mapping);
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(e: FormEvent) {
    e.preventDefault();
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const res = await onTestConnection({
        mapping,
        testPhone: testPhone.trim() || undefined,
        testName: testName.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof ApiError ? err.message : 'تعذر اختبار الاتصال بـ Supabase.');
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="space-y-8">
      {/* Env status notice */}
      {!supabaseEnvConfigured && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-950">
          <p className="font-semibold">تنبيه إعدادات الخادم</p>
          <p className="mt-1 leading-relaxed">
            متغيرات البيئة <span className="font-mono">SUPABASE_URL</span> و{' '}
            <span className="font-mono">SUPABASE_KEY</span> غير مضبوطة حالياً على الخادم. يمكنك حفظ
            أسماء الجدول والأعمدة الآن، وبمجرد إضافتهما في إعدادات الاستضافة (Render / Koyeb) سيعمل
            البحث تلقائياً.
          </p>
        </div>
      )}

      {/* Mapping Form */}
      <form
        onSubmit={handleSave}
        className="bg-white border border-slate-200 rounded-xl p-6 space-y-6"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-200">
          <div>
            <h2 className="text-lg font-bold text-slate-900">
              ربط جدول وأعمدة قاعدة بيانات المكتب الموجودة في Supabase
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              أدخل الأسماء الحقيقية للجدول والأعمدة الموجودة مسبقاً في قاعدة بياناتك. لا ينشئ النظام
              أي جداول أو أعمدة جديدة.
            </p>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="h-10 px-5 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'جاري الحفظ...' : 'حفظ أسماء الجدول والأعمدة'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          <div>
            <label htmlFor="sb-table" className="block text-sm font-medium text-slate-800 mb-1.5">
              اسم الجدول في Supabase
            </label>
            <input
              id="sb-table"
              type="text"
              dir="ltr"
              value={mapping.tableName}
              onChange={(e) => updateField('tableName', e.target.value)}
              placeholder="transactions"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div>
            <label htmlFor="sb-name" className="block text-sm font-medium text-slate-800 mb-1.5">
              عمود اسم المواطن
            </label>
            <input
              id="sb-name"
              type="text"
              dir="ltr"
              value={mapping.nameColumn}
              onChange={(e) => updateField('nameColumn', e.target.value)}
              placeholder="full_name"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div>
            <label htmlFor="sb-phone" className="block text-sm font-medium text-slate-800 mb-1.5">
              عمود رقم الهاتف (يُطابق بآخر 10 أرقام)
            </label>
            <input
              id="sb-phone"
              type="text"
              dir="ltr"
              value={mapping.phoneColumn}
              onChange={(e) => updateField('phoneColumn', e.target.value)}
              placeholder="phone"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div>
            <label htmlFor="sb-ministry" className="block text-sm font-medium text-slate-800 mb-1.5">
              عمود الجهة / الوزارة
            </label>
            <input
              id="sb-ministry"
              type="text"
              dir="ltr"
              value={mapping.ministryColumn}
              onChange={(e) => updateField('ministryColumn', e.target.value)}
              placeholder="ministry"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div>
            <label htmlFor="sb-status" className="block text-sm font-medium text-slate-800 mb-1.5">
              عمود حالة المعاملة
            </label>
            <input
              id="sb-status"
              type="text"
              dir="ltr"
              value={mapping.statusColumn}
              onChange={(e) => updateField('statusColumn', e.target.value)}
              placeholder="status"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div>
            <label htmlFor="sb-receipt" className="block text-sm font-medium text-slate-800 mb-1.5">
              عمود حالة الاستلام
            </label>
            <input
              id="sb-receipt"
              type="text"
              dir="ltr"
              value={mapping.receiptColumn}
              onChange={(e) => updateField('receiptColumn', e.target.value)}
              placeholder="received_status"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>
        </div>

        {/* Strict Column Allowlist Guarantee */}
        <div className="pt-5 border-t border-slate-200 flex items-start gap-3 text-sm text-slate-600">
          <Shield className="w-5 h-5 text-emerald-800 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold text-slate-900">
              سياسة حجب البيانات الداخلية (القراءة المقيدة)
            </p>
            <p className="leading-relaxed">
              يقوم الخادم بقراءة الأعمدة الأربعة المسموحة فقط (
              <span className="font-medium text-slate-800">
                الاسم، الجهة/الوزارة، حالة المعاملة، الاستلام
              </span>
              ) بعد المطابقة بآخر 10 أرقام من هاتف المرسل أو اسمه. لا يتم جلب أي عمود للملاحظات
              الداخلية أو أسماء المعرّفين نهائياً من قاعدة البيانات.
            </p>
          </div>
        </div>
      </form>

      {/* Connection & Lookup Tester */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900">اختبار الاتصال والبحث في السجل</h2>
            <p className="text-sm text-slate-600 mt-1">
              تحقق من صحة أسماء الجدول والأعمدة قبل حفظها، أو جرّب البحث برقم هاتف أو اسم مراجع.
            </p>
          </div>
          <Database className="w-5 h-5 text-slate-400 shrink-0" />
        </div>

        <form onSubmit={handleTest} className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
          <div className="md:col-span-4">
            <label htmlFor="test-phone" className="block text-xs font-medium text-slate-700 mb-1.5">
              رقم هاتف للاختبار (اختياري)
            </label>
            <input
              id="test-phone"
              type="text"
              dir="ltr"
              value={testPhone}
              onChange={(e) => setTestPhone(e.target.value)}
              placeholder="07801234567"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div className="md:col-span-5">
            <label htmlFor="test-name" className="block text-xs font-medium text-slate-700 mb-1.5">
              أو اسم مواطن للاختبار (اختياري)
            </label>
            <input
              id="test-name"
              type="text"
              value={testName}
              onChange={(e) => setTestName(e.target.value)}
              placeholder="الاسم الثلاثي أو جزء منه"
              className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </div>

          <div className="md:col-span-3">
            <button
              type="submit"
              disabled={testing}
              className="w-full h-10 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-sm font-medium inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Search className="w-4 h-4" />
              <span>{testing ? 'جاري الفحص...' : 'اختبار الاتصال والبحث'}</span>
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
                  : 'border-red-200 bg-red-50 text-red-800'
              }`}
            >
              {testResult.message}
            </div>

            {testResult.records.length > 0 && (
              <div className="overflow-x-auto border border-slate-200 rounded-lg">
                <table className="w-full text-sm text-right">
                  <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-600">
                    <tr>
                      <th className="py-3 px-4 font-semibold">الاسم</th>
                      <th className="py-3 px-4 font-semibold">الجهة / الوزارة</th>
                      <th className="py-3 px-4 font-semibold">حالة المعاملة</th>
                      <th className="py-3 px-4 font-semibold">الاستلام</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {testResult.records.map((rec, idx) => (
                      <tr key={idx} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4 font-medium text-slate-900">{rec.name}</td>
                        <td className="py-3 px-4 text-slate-700">{rec.ministry}</td>
                        <td className="py-3 px-4 text-slate-700">{rec.status}</td>
                        <td className="py-3 px-4 text-slate-700">{rec.receipt}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
