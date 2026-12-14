import type {
  DigitalCardFieldConfig,
  DigitalCardSettings,
  DigitalCardTheme,
  DigitalInquiryCard,
  OfficeInfoConfig,
} from '../types';

export const DEFAULT_CARD_FIELDS: DigitalCardFieldConfig[] = [
  { key: 'citizenName', label: 'الاسم الكامل', visible: true },
  { key: 'requestType', label: 'نوع الطلب / المعاملة', visible: true },
  { key: 'ministry', label: 'الوزارة / الجهة', visible: true },
  { key: 'referenceNumber', label: 'رقم القيد / الصادر وتاريخه', visible: true },
  { key: 'status', label: 'الحالة الحالية', visible: true },
  { key: 'receiptStatus', label: 'حالة الاستلام', visible: true },
  { key: 'publicNote', label: 'ملاحظات عامة للمراجع', visible: false },
];

export const DEFAULT_WHATSAPP_CARD_TEMPLATE = [
  'أهلاً وسهلاً بك أخي/أختي {name}، وياك مكتب النائب علا الناشي.',
  'تم التحقق من طلبك المسجّل لدينا بالتفاصيل التالية:',
  '',
  '{details}',
  '',
  '{closing}',
  '',
  'البطاقة الرقمية التفاعلية لطلبك (للحفظ والمشاركة):',
  '{card_url}',
].join('\n');

export function createDefaultCardSettings(): DigitalCardSettings {
  return {
    theme: 'classic',
    primaryColor: '#064e3b',
    secondaryColor: '#b45309',
    headerTitle: 'مكتب النائب علا الناشي',
    headerSubtitle: 'مكتب النائب علا الناشي – متابعة طلبات المواطنين',
    closingMessage:
      'نؤكد لكم حرص مكتب النائب علا الناشي على متابعة معاملتكم بكل اهتمام وأمانة، ونسعد دائماً بخدمتكم واستقبالكم في مقر المكتب.',
    publicNoteText:
      'لأي استفسار إضافي بخصوص معاملتك، يسعدنا تواصلك معنا أو مراجعة مقر المكتب خلال أوقات الدوام الرسمي.',
    showOfficeFooter: true,
    fields: DEFAULT_CARD_FIELDS.map((f) => ({ ...f })),
    whatsappTemplate: DEFAULT_WHATSAPP_CARD_TEMPLATE,
  };
}

export const CARD_THEME_OPTIONS: Array<{
  id: DigitalCardTheme;
  name: string;
  description: string;
}> = [
  {
    id: 'classic',
    name: 'رسمي كلاسيكي',
    description: 'ترويسة رسمية عميقة وإطار مرتب وألوان هادئة تليق بالكتب والمراجعات الرسمية.',
  },
  {
    id: 'modern',
    name: 'عصري بطاقي',
    description: 'حدود ناعمة وتدرج لوني متوازن وتقسيم بطاقي واضح ومريح جداً للقراءة على الهاتف.',
  },
  {
    id: 'compact',
    name: 'مختصر أنيق',
    description: 'تصميم خفيف ومباشر يعرض حالة الطلب والبيانات الأساسية بسرعة وبدون إطالة.',
  },
];

export const OFFICIAL_COLOR_PRESETS: Array<{
  name: string;
  primary: string;
  secondary: string;
}> = [
  { name: 'زمردي رسمي', primary: '#064e3b', secondary: '#b45309' },
  { name: 'كحلي برلماني', primary: '#0f2942', secondary: '#c28a2e' },
  { name: 'أخضر زيتوني', primary: '#1e3a2f', secondary: '#8c6239' },
  { name: 'عنابي وقور', primary: '#5b1f2b', secondary: '#b07d3c' },
];

export const WHATSAPP_TEMPLATE_VARIABLES: Array<{ token: string; label: string }> = [
  { token: '{name}', label: 'اسم المواطن' },
  { token: '{type}', label: 'نوع الطلب' },
  { token: '{ministry}', label: 'الوزارة / الجهة' },
  { token: '{reference}', label: 'رقم الصادر / القيد' },
  { token: '{status}', label: 'الحالة الحالية' },
  { token: '{receipt_status}', label: 'حالة الاستلام' },
  { token: '{details}', label: 'تفاصيل الطلب الكاملة' },
  { token: '{closing}', label: 'الرسالة الختامية' },
  { token: '{card_url}', label: 'رابط البطاقة الرقمية' },
];

export function sanitizeHexColor(hex: string | undefined, fallback: string): string {
  if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex.trim())) {
    return hex.trim().toLowerCase();
  }
  return fallback;
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = sanitizeHexColor(hex, '#064e3b').slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function mixHexColors(hexA: string, hexB: string, ratioB: number): string {
  const a = sanitizeHexColor(hexA, '#064e3b').slice(1);
  const b = sanitizeHexColor(hexB, '#0f172a').slice(1);
  const r = Math.round(
    parseInt(a.slice(0, 2), 16) * (1 - ratioB) + parseInt(b.slice(0, 2), 16) * ratioB
  );
  const g = Math.round(
    parseInt(a.slice(2, 4), 16) * (1 - ratioB) + parseInt(b.slice(2, 4), 16) * ratioB
  );
  const bl = Math.round(
    parseInt(a.slice(4, 6), 16) * (1 - ratioB) + parseInt(b.slice(4, 6), 16) * ratioB
  );
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl
    .toString(16)
    .padStart(2, '0')}`;
}

export function isLightHexColor(hex: string): boolean {
  const clean = sanitizeHexColor(hex, '#064e3b').slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.68;
}

/**
 * Builds a realistic sample DigitalInquiryCard from the current unsaved editor settings
 * for instant Live Preview inside the Admin Dashboard.
 */
export function buildPreviewCardFromSettings(
  settings: DigitalCardSettings,
  officeInfo: OfficeInfoConfig
): DigitalInquiryCard {
  const sample = {
    citizenName: 'حيدر كاظم حسن العامري',
    citizenReferenceId: 'ONA-2026-0418',
    requestType: 'كتاب متابعة تعيين ونقل خدمات',
    ministry: 'وزارة التربية – مديرية تربية ذي قار',
    outgoingNumber: '482 / م.ن',
    outgoingDate: '2026/04/12',
    completionStatus: 'تم إصدار الكتاب وإرساله للجهة المعنية',
    receiptStatus: 'جاهز للاستلام من مقر المكتب',
  };

  const citizenNameField = settings.fields.find((f) => f.key === 'citizenName');
  const showCitizenName = citizenNameField ? citizenNameField.visible : true;
  const citizenNameLabel = citizenNameField?.label || 'الاسم الكامل';
  const showReference =
    settings.fields.find((f) => f.key === 'referenceNumber')?.visible ?? true;

  const publicDetails: Array<{ label: string; value: string }> = [];
  for (const field of settings.fields) {
    if (!field.visible || field.key === 'citizenName') continue;
    if (field.key === 'requestType') {
      publicDetails.push({ label: field.label, value: sample.requestType });
    } else if (field.key === 'ministry') {
      publicDetails.push({ label: field.label, value: sample.ministry });
    } else if (field.key === 'referenceNumber') {
      publicDetails.push({
        label: field.label,
        value: `${sample.outgoingNumber} — بتاريخ ${sample.outgoingDate}`,
      });
    } else if (field.key === 'status') {
      publicDetails.push({ label: field.label, value: sample.completionStatus });
    } else if (field.key === 'receiptStatus') {
      publicDetails.push({ label: field.label, value: sample.receiptStatus });
    } else if (field.key === 'publicNote' && settings.publicNoteText.trim()) {
      publicDetails.push({ label: field.label, value: settings.publicNoteText.trim() });
    }
  }

  if (publicDetails.length === 0) {
    publicDetails.push({ label: 'الحالة الحالية', value: sample.completionStatus });
  }

  return {
    id: 'preview-sample-card',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    officeName: officeInfo.officeName || 'مكتب النائب علا الناشي',
    officeAddress:
      officeInfo.address || 'الناصرية – حي الشموخ، مقابل مجمع تينا السكني',
    officeHours:
      officeInfo.workingHours || 'يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً',
    citizenName: sample.citizenName,
    citizenReferenceId: showReference ? sample.citizenReferenceId : undefined,
    totalRequests: 1,
    items: [
      {
        kind: 'transaction',
        categoryLabel: 'معاملة إدارية',
        title: sample.requestType,
        ministryOrPlace: sample.ministry,
        referenceNumber: showReference ? sample.outgoingNumber : undefined,
        referenceDate: showReference ? sample.outgoingDate : undefined,
        status: sample.completionStatus,
        secondaryStatus: sample.receiptStatus,
        publicDetails,
      },
    ],
    closingMessage:
      settings.closingMessage.trim() || createDefaultCardSettings().closingMessage,
    theme: settings.theme,
    primaryColor: sanitizeHexColor(settings.primaryColor, '#064e3b'),
    secondaryColor: sanitizeHexColor(settings.secondaryColor, '#b45309'),
    headerTitle: settings.headerTitle.trim() || officeInfo.officeName || 'مكتب النائب علا الناشي',
    headerSubtitle:
      settings.headerSubtitle.trim() || 'مكتب النائب علا الناشي – متابعة طلبات المواطنين',
    showCitizenName,
    citizenNameLabel,
    showOfficeFooter: settings.showOfficeFooter,
  };
}

export function renderPreviewWhatsAppMessage(
  settings: DigitalCardSettings,
  previewCard: DigitalInquiryCard
): string {
  const sampleUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/card/AbC9xYz123456789`
      : '/card/AbC9xYz123456789';

  const primaryItem = previewCard.items[0];
  const detailsBlock = [
    `${primaryItem?.categoryLabel || 'معاملة إدارية'}:`,
    ...(primaryItem?.publicDetails.map((d) => `• ${d.label}: ${d.value}`) ?? []),
  ].join('\n');

  const referenceSummary =
    primaryItem?.referenceNumber && primaryItem?.referenceDate
      ? `${primaryItem.referenceNumber} بتاريخ ${primaryItem.referenceDate}`
      : previewCard.citizenReferenceId || 'غير محدد';

  const replacements: Record<string, string> = {
    '{name}': previewCard.citizenName,
    '{type}': primaryItem?.title || 'معاملة إدارية',
    '{ministry}': primaryItem?.ministryOrPlace || 'غير محددة',
    '{reference}': referenceSummary,
    '{status}': primaryItem?.status || 'قيد المتابعة',
    '{receipt_status}': primaryItem?.secondaryStatus || 'غير محدد',
    '{count}': String(previewCard.totalRequests),
    '{details}': detailsBlock,
    '{closing}': previewCard.closingMessage,
    '{card_url}': sampleUrl,
  };

  let rendered = settings.whatsappTemplate || DEFAULT_WHATSAPP_CARD_TEMPLATE;
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.split(token).join(value);
  }
  rendered = rendered.replace(/\n{3,}/g, '\n\n').trim();
  if (!rendered.includes(sampleUrl)) {
    rendered = `${rendered}\n\nالبطاقة الرقمية التفاعلية لطلبك (للحفظ والمشاركة):\n${sampleUrl}`;
  }
  return rendered;
}
