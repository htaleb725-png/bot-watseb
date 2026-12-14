import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  Lock,
  MessageSquare,
  Palette,
  RotateCcw,
  Save,
  Smartphone,
} from 'lucide-react';
import {
  buildPreviewCardFromSettings,
  CARD_THEME_OPTIONS,
  createDefaultCardSettings,
  OFFICIAL_COLOR_PRESETS,
  renderPreviewWhatsAppMessage,
  sanitizeHexColor,
  WHATSAPP_TEMPLATE_VARIABLES,
} from '../lib/cardDefaults';
import type {
  AppConfig,
  DigitalCardFieldKey,
  DigitalCardSettings,
  DigitalCardTheme,
} from '../types';
import { DigitalCardView } from './DigitalCardView';

interface CardSettingsSectionProps {
  config: AppConfig;
  onSaveCardSettings: (cardSettings: DigitalCardSettings) => Promise<void>;
}

const FIELD_DESCRIPTIONS: Record<DigitalCardFieldKey, string> = {
  citizenName: 'يظهر في الشريط التعريفي العلوي باسم المواطن الثلاثي أو الرباعي المطابق.',
  requestType: 'نوع المعاملة الإدارية أو موضوع المقابلة المسجّلة للمواطن.',
  ministry: 'الوزارة أو الدائرة الحكومية المعنية بالطلب.',
  referenceNumber: 'رقم الصادر وتاريخه أو الرقم التعريفي (ONA) إن وُجد.',
  status: 'حالة الإنجاز أو الحالة الحالية للطلب.',
  receiptStatus: 'حالة الاستلام المسموحة للمواطن.',
  publicNote: 'ملاحظة عامة موحّدة تُعرض للمراجع (بدون أي ملاحظات إدارية داخلية).',
};

export function CardSettingsSection({
  config,
  onSaveCardSettings,
}: CardSettingsSectionProps) {
  const [draft, setDraft] = useState<DigitalCardSettings>(() =>
    structuredClone(config.cardSettings ?? createDefaultCardSettings())
  );
  const [primaryHexInput, setPrimaryHexInput] = useState(
    config.cardSettings?.primaryColor ?? '#064e3b'
  );
  const [secondaryHexInput, setSecondaryHexInput] = useState(
    config.cardSettings?.secondaryColor ?? '#b45309'
  );
  const [previewTab, setPreviewTab] = useState<'card' | 'whatsapp'>('card');
  const [saving, setSaving] = useState(false);

  const templateRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const next = structuredClone(config.cardSettings ?? createDefaultCardSettings());
    setDraft(next);
    setPrimaryHexInput(next.primaryColor);
    setSecondaryHexInput(next.secondaryColor);
  }, [config.cardSettings]);

  const previewCard = useMemo(
    () => buildPreviewCardFromSettings(draft, config.officeInfo),
    [draft, config.officeInfo]
  );

  const previewWhatsAppText = useMemo(
    () => renderPreviewWhatsAppMessage(draft, previewCard),
    [draft, previewCard]
  );

  function handleSelectTheme(theme: DigitalCardTheme) {
    setDraft((prev) => ({ ...prev, theme }));
  }

  function handleApplyPreset(primary: string, secondary: string) {
    setDraft((prev) => ({ ...prev, primaryColor: primary, secondaryColor: secondary }));
    setPrimaryHexInput(primary);
    setSecondaryHexInput(secondary);
  }

  function handlePrimaryHexChange(value: string) {
    setPrimaryHexInput(value);
    if (/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
      setDraft((prev) => ({ ...prev, primaryColor: value.trim().toLowerCase() }));
    }
  }

  function handleSecondaryHexChange(value: string) {
    setSecondaryHexInput(value);
    if (/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
      setDraft((prev) => ({ ...prev, secondaryColor: value.trim().toLowerCase() }));
    }
  }

  function handleToggleField(key: DigitalCardFieldKey) {
    setDraft((prev) => ({
      ...prev,
      fields: prev.fields.map((f) =>
        f.key === key ? { ...f, visible: !f.visible } : f
      ),
    }));
  }

  function handleFieldLabelChange(key: DigitalCardFieldKey, label: string) {
    setDraft((prev) => ({
      ...prev,
      fields: prev.fields.map((f) => (f.key === key ? { ...f, label } : f)),
    }));
  }

  function handleMoveField(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= draft.fields.length) return;
    setDraft((prev) => {
      const next = [...prev.fields];
      const current = next[index];
      const swapped = next[target];
      if (!current || !swapped) return prev;
      next[index] = swapped;
      next[target] = current;
      return { ...prev, fields: next };
    });
  }

  function handleInsertVariable(token: string) {
    const textarea = templateRef.current;
    if (!textarea) {
      setDraft((prev) => ({
        ...prev,
        whatsappTemplate: `${prev.whatsappTemplate} ${token}`,
      }));
      return;
    }

    const start = textarea.selectionStart ?? draft.whatsappTemplate.length;
    const end = textarea.selectionEnd ?? draft.whatsappTemplate.length;
    const nextText =
      draft.whatsappTemplate.slice(0, start) +
      token +
      draft.whatsappTemplate.slice(end);

    setDraft((prev) => ({ ...prev, whatsappTemplate: nextText }));
    requestAnimationFrame(() => {
      textarea.focus();
      const cursor = start + token.length;
      textarea.setSelectionRange(cursor, cursor);
    });
  }

  function handleResetDefaults() {
    const defaults = createDefaultCardSettings();
    setDraft(defaults);
    setPrimaryHexInput(defaults.primaryColor);
    setSecondaryHexInput(defaults.secondaryColor);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const cleanPayload: DigitalCardSettings = {
        ...draft,
        primaryColor: sanitizeHexColor(draft.primaryColor, '#064e3b'),
        secondaryColor: sanitizeHexColor(draft.secondaryColor, '#b45309'),
      };
      await onSaveCardSettings(cleanPayload);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {/* Page Header & Primary Save / Reset Actions */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-slate-900">
            إعدادات شكل البطاقة الرقمية ورسالة المواطن
          </h2>
          <p className="text-sm text-slate-600 mt-1 leading-relaxed">
            خصّص قالب وألوان البطاقة الرقمية والحقول المسموحة وقالب رسالة الواتساب، وشاهد
            المعاينة الحية فوراً قبل الحفظ.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleResetDefaults}
            disabled={saving}
            className="h-10 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="w-4 h-4" />
            <span>استعادة الشكل الافتراضي</span>
          </button>

          <button
            type="submit"
            disabled={saving}
            className="h-10 px-5 rounded-lg bg-emerald-900 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'جاري الحفظ...' : 'حفظ التعديلات'}</span>
          </button>
        </div>
      </section>

      {/* Main Split Workspace: Editor (7 cols) + Sticky Live Preview (5 cols) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left/Right Editor Controls */}
        <div className="xl:col-span-7 space-y-6">
          {/* 1. Card Theme / Style Selector */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2 text-slate-900">
              <Palette className="w-4 h-4 text-emerald-800" />
              <h3 className="text-base font-bold">1. اختيار قالب البطاقة (النمط البصري)</h3>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {CARD_THEME_OPTIONS.map((option) => {
                const active = draft.theme === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => handleSelectTheme(option.id)}
                    className={`text-right rounded-xl border p-4 transition-colors cursor-pointer space-y-3 ${
                      active
                        ? 'border-emerald-800 bg-emerald-50/40 ring-1 ring-emerald-800'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    {/* Crisp Mini Wireframe */}
                    <div className="h-16 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden flex flex-col">
                      {option.id === 'classic' && (
                        <>
                          <div
                            className="h-6 border-b-2"
                            style={{
                              backgroundColor: draft.primaryColor,
                              borderBottomColor: draft.secondaryColor,
                            }}
                          />
                          <div className="p-2 space-y-1.5">
                            <div className="h-1.5 w-3/4 rounded bg-slate-300" />
                            <div className="h-1.5 w-1/2 rounded bg-slate-200" />
                          </div>
                        </>
                      )}
                      {option.id === 'modern' && (
                        <>
                          <div
                            className="h-7 rounded-b-lg"
                            style={{
                              background: `linear-gradient(135deg, ${draft.primaryColor}, ${draft.secondaryColor})`,
                            }}
                          />
                          <div className="p-1.5">
                            <div className="h-6 rounded-md bg-white border border-slate-200" />
                          </div>
                        </>
                      )}
                      {option.id === 'compact' && (
                        <>
                          <div
                            className="h-1.5"
                            style={{ backgroundColor: draft.primaryColor }}
                          />
                          <div className="p-2 space-y-1.5 bg-white flex-1">
                            <div className="h-2 w-2/3 rounded bg-slate-700" />
                            <div className="h-1.5 w-full rounded bg-slate-200" />
                            <div className="h-1.5 w-4/5 rounded bg-slate-200" />
                          </div>
                        </>
                      )}
                    </div>

                    <div>
                      <p className="text-sm font-bold text-slate-900">{option.name}</p>
                      <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                        {option.description}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 2. Colors, Headers & Closing Message */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
            <h3 className="text-base font-bold text-slate-900">
              2. الألوان والعناوين والرسالة الترحيبية
            </h3>

            {/* Curated Official Color Presets */}
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-600">
                لوحات ألوان رسمية جاهزة (اختيار سريع):
              </p>
              <div className="flex flex-wrap gap-2">
                {OFFICIAL_COLOR_PRESETS.map((preset) => {
                  const isCurrent =
                    draft.primaryColor.toLowerCase() === preset.primary &&
                    draft.secondaryColor.toLowerCase() === preset.secondary;
                  return (
                    <button
                      key={preset.name}
                      type="button"
                      onClick={() => handleApplyPreset(preset.primary, preset.secondary)}
                      className={`h-9 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-2 transition-colors cursor-pointer ${
                        isCurrent
                          ? 'border-emerald-800 bg-emerald-50 text-emerald-950'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <span className="inline-flex items-center -space-x-1 space-x-reverse">
                        <span
                          className="w-3.5 h-3.5 rounded-full border border-white"
                          style={{ backgroundColor: preset.primary }}
                        />
                        <span
                          className="w-3.5 h-3.5 rounded-full border border-white"
                          style={{ backgroundColor: preset.secondary }}
                        />
                      </span>
                      <span>{preset.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Primary & Secondary Color Pickers */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="card-primary-color"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  اللون الرئيسي للبطاقة
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="card-primary-color"
                    type="color"
                    value={draft.primaryColor}
                    onChange={(e) => handlePrimaryHexChange(e.target.value)}
                    className="w-11 h-10 p-1 rounded-lg border border-slate-300 bg-white cursor-pointer shrink-0"
                  />
                  <input
                    type="text"
                    dir="ltr"
                    value={primaryHexInput}
                    onChange={(e) => handlePrimaryHexChange(e.target.value)}
                    placeholder="#064e3b"
                    className="flex-1 h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="card-secondary-color"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  اللون الثانوي (الخط الزخرفي / التدرج)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="card-secondary-color"
                    type="color"
                    value={draft.secondaryColor}
                    onChange={(e) => handleSecondaryHexChange(e.target.value)}
                    className="w-11 h-10 p-1 rounded-lg border border-slate-300 bg-white cursor-pointer shrink-0"
                  />
                  <input
                    type="text"
                    dir="ltr"
                    value={secondaryHexInput}
                    onChange={(e) => handleSecondaryHexChange(e.target.value)}
                    placeholder="#b45309"
                    className="flex-1 h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-mono text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                  />
                </div>
              </div>
            </div>

            {/* Header Title & Subtitle */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="card-header-title"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  العنوان الرئيسي للترويسة
                </label>
                <input
                  id="card-header-title"
                  type="text"
                  value={draft.headerTitle}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, headerTitle: e.target.value }))
                  }
                  placeholder="مكتب النائب علا الناشي"
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                />
              </div>

              <div>
                <label
                  htmlFor="card-header-subtitle"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  العنوان الفرعي للبطاقة
                </label>
                <input
                  id="card-header-subtitle"
                  type="text"
                  value={draft.headerSubtitle}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, headerSubtitle: e.target.value }))
                  }
                  placeholder="مكتب النائب علا الناشي – متابعة طلبات المواطنين"
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                />
              </div>
            </div>

            {/* Warm Closing Message */}
            <div>
              <label
                htmlFor="card-closing-msg"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                الرسالة الترحيبية / الختامية (تظهر في البطاقة ورسالة الواتساب)
              </label>
              <textarea
                id="card-closing-msg"
                rows={3}
                value={draft.closingMessage}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, closingMessage: e.target.value }))
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 leading-relaxed focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
              />
            </div>

            {/* Public Guidance Note & Footer Toggle */}
            <div className="space-y-3 pt-2 border-t border-slate-200">
              <div>
                <label
                  htmlFor="card-public-note"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  نص الملاحظات العامة (يظهر فقط عند تفعيل حقل «ملاحظات عامة للمراجع» أدناه)
                </label>
                <input
                  id="card-public-note"
                  type="text"
                  value={draft.publicNoteText}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, publicNoteText: e.target.value }))
                  }
                  className="w-full h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                />
              </div>

              <label className="flex items-center justify-between gap-3 pt-1 cursor-pointer">
                <span className="text-sm font-medium text-slate-800">
                  إظهار عنوان مقر المكتب وأوقات الدوام أسفل البطاقة
                </span>
                <input
                  type="checkbox"
                  checked={draft.showOfficeFooter}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, showOfficeFooter: e.target.checked }))
                  }
                  className="w-4 h-4 accent-emerald-800 cursor-pointer"
                />
              </label>
            </div>
          </section>

          {/* 3. Allowed Fields Visibility & Ordering */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  3. الحقول الظاهرة للمواطن وترتيبها
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  يمكنك إظهار أو إخفاء أي حقل مسموح، تعديل تسميته، أو تغيير ترتيبه للأعلى والأسفل.
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-emerald-950">
              <Lock className="w-4 h-4 text-emerald-800 shrink-0 mt-0.5" />
              <span className="leading-relaxed">
                حماية تلقائية للخصوصية: الحقول الإدارية الحساسة (ملاحظات الكادر، أرقام الهواتف،
                والبيانات الداخلية) محجوبة برمجياً بشكل دائم ولا يمكن عرضها في البطاقة أو الرسالة.
              </span>
            </div>

            <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden">
              {draft.fields.map((field, index) => (
                <div
                  key={field.key}
                  className={`p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    field.visible ? 'bg-white' : 'bg-slate-50/90'
                  }`}
                >
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    <button
                      type="button"
                      onClick={() => handleToggleField(field.key)}
                      aria-label={field.visible ? `إخفاء ${field.label}` : `إظهار ${field.label}`}
                      className={`mt-0.5 h-9 px-2.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 ${
                        field.visible
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                          : 'border-slate-300 bg-white text-slate-500'
                      }`}
                    >
                      {field.visible ? (
                        <Eye className="w-3.5 h-3.5" />
                      ) : (
                        <EyeOff className="w-3.5 h-3.5" />
                      )}
                      <span>{field.visible ? 'ظاهر' : 'مخفي'}</span>
                    </button>

                    <div className="flex-1 min-w-0 space-y-1">
                      <input
                        type="text"
                        value={field.label}
                        onChange={(e) => handleFieldLabelChange(field.key, e.target.value)}
                        aria-label={`تسمية حقل ${field.key}`}
                        className="w-full h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-semibold text-slate-900 focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
                      />
                      <p className="text-xs text-slate-500 leading-relaxed">
                        {FIELD_DESCRIPTIONS[field.key]}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                    <button
                      type="button"
                      onClick={() => handleMoveField(index, -1)}
                      disabled={index === 0}
                      aria-label="نقل للأعلى"
                      className="h-8 w-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-700 flex items-center justify-center cursor-pointer"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleMoveField(index, 1)}
                      disabled={index === draft.fields.length - 1}
                      aria-label="نقل للأسفل"
                      className="h-8 w-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-700 flex items-center justify-center cursor-pointer"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* 4. WhatsApp Companion Caption Template */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                4. تخصيص رسالة الواتساب المرفقة مع صورة البطاقة (PNG)
              </h3>
              <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                عند مطابقة الاسم الثلاثي بنسبة 100%، يرسل البوت صورة البطاقة الرقمية مباشرة داخل
                واتساب مرفقة بهذا النص الترحيبي (بدون روابط خارجية). اضغط على أي متغير لإدراجه.
              </p>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {WHATSAPP_TEMPLATE_VARIABLES.map((v) => (
                <button
                  key={v.token}
                  type="button"
                  onClick={() => handleInsertVariable(v.token)}
                  className="h-8 px-2.5 rounded-md border border-slate-200 bg-slate-50 hover:bg-emerald-50 hover:border-emerald-200 text-xs text-slate-800 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <span dir="ltr" className="font-mono font-semibold text-emerald-900">
                    {v.token}
                  </span>
                  <span className="text-slate-500">{v.label}</span>
                </button>
              ))}
            </div>

            <textarea
              ref={templateRef}
              rows={8}
              value={draft.whatsappTemplate}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, whatsappTemplate: e.target.value }))
              }
              className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-3 text-sm text-slate-900 leading-relaxed focus:border-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-800/15"
            />
          </section>
        </div>

        {/* Sticky Live Preview Column */}
        <aside className="xl:col-span-5 xl:sticky xl:top-20 space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
              <div>
                <h3 className="text-sm font-bold text-slate-900">معاينة حية فورية</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  تتحدث تلقائياً مع كل تعديل قبل الحفظ
                </p>
              </div>

              <div className="inline-flex p-1 rounded-lg bg-slate-100 border border-slate-200">
                <button
                  type="button"
                  onClick={() => setPreviewTab('card')}
                  className={`h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                    previewTab === 'card'
                      ? 'bg-white text-emerald-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  <span>البطاقة</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewTab('whatsapp')}
                  className={`h-8 px-2.5 rounded-md text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                    previewTab === 'whatsapp'
                      ? 'bg-white text-emerald-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  <span>واتساب</span>
                </button>
              </div>
            </div>

            {previewTab === 'card' ? (
              <div className="bg-slate-100/90 rounded-xl p-3 sm:p-4">
                <DigitalCardView card={previewCard} isPreview />
              </div>
            ) : (
              <div className="rounded-xl border border-slate-200 bg-[#efeae2] p-4 space-y-2">
                <div className="bg-[#d9fdd3] border border-emerald-200/70 rounded-xl rounded-tr-xs p-3 shadow-xs space-y-3">
                  {/* Embedded PNG Card Preview inside WhatsApp bubble */}
                  <div className="rounded-lg overflow-hidden border border-slate-200 bg-white">
                    <div
                      className="px-3.5 py-2.5 border-b-2 text-white"
                      style={{
                        backgroundColor: draft.primaryColor,
                        borderBottomColor: draft.secondaryColor,
                      }}
                    >
                      <p className="text-[10px] opacity-85 truncate">{draft.headerSubtitle}</p>
                      <p className="text-xs font-bold truncate mt-0.5">{draft.headerTitle}</p>
                    </div>
                    <div className="px-3.5 py-2.5 bg-slate-50/70 space-y-1">
                      <p className="text-xs font-bold text-slate-900">{previewCard.citizenName}</p>
                      <p className="text-[11px] text-slate-600 truncate">
                        {previewCard.items[0]?.title} — {previewCard.items[0]?.status}
                      </p>
                    </div>
                  </div>

                  <p className="text-xs sm:text-sm text-slate-900 whitespace-pre-line leading-relaxed break-words px-1">
                    {previewWhatsAppText}
                  </p>
                  <div className="text-left text-[11px] text-slate-500 tabular-nums px-1">
                    10:24 ص
                  </div>
                </div>
                <p className="text-[11px] text-slate-600 text-center pt-1">
                  نموذج مباشر لصورة البطاقة (PNG) مع الرسالة كما تصل للمواطن في واتساب
                </p>
              </div>
            )}
          </div>
        </aside>
      </div>
    </form>
  );
}
