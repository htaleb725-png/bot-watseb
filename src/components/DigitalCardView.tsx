import { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Download,
  FileText,
  MapPin,
  Printer,
  Share2,
  ShieldCheck,
} from 'lucide-react';
import {
  hexToRgba,
  isLightHexColor,
  mixHexColors,
  sanitizeHexColor,
} from '../lib/cardDefaults';
import { exportDigitalCardAsPng } from '../lib/cardPngExport';
import type { DigitalInquiryCard } from '../types';

interface DigitalCardViewProps {
  card: DigitalInquiryCard;
  isPreview?: boolean;
}

function formatArabicIssuedDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('ar-IQ', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function DigitalCardView({ card, isPreview = false }: DigitalCardViewProps) {
  const [savingImage, setSavingImage] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!actionNotice) return;
    const timer = setTimeout(() => setActionNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [actionNotice]);

  const theme = card.theme ?? 'classic';
  const primaryColor = sanitizeHexColor(card.primaryColor, '#064e3b');
  const secondaryColor = sanitizeHexColor(card.secondaryColor, '#b45309');
  const lightTextOnPrimary = !isLightHexColor(primaryColor);

  const headerTitle = card.headerTitle?.trim() || card.officeName || 'مكتب النائب علا الناشي';
  const headerSubtitle =
    card.headerSubtitle?.trim() || 'بطاقة استعلام رقمية رسمية عن حالة الطلب';
  const showCitizenName = card.showCitizenName !== false;
  const citizenNameLabel = card.citizenNameLabel || 'اسم مقدم الطلب';
  const showOfficeFooter = card.showOfficeFooter !== false;

  const isModern = theme === 'modern';
  const isCompact = theme === 'compact';

  const modernHeaderBg = `linear-gradient(135deg, ${primaryColor} 0%, ${mixHexColors(
    primaryColor,
    secondaryColor,
    0.34
  )} 100%)`;

  async function handleSavePng() {
    if (savingImage) return;
    setSavingImage(true);
    setActionNotice(null);
    try {
      await exportDigitalCardAsPng(card);
      setActionNotice({
        type: 'success',
        text: isPreview
          ? 'تم تنزيل صورة المعاينة (PNG) بنجاح للتأكد من الشكل النهائي.'
          : 'تم حفظ البطاقة الرقمية كصورة عالية الدقة على جهازك.',
      });
    } catch (err) {
      setActionNotice({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'تعذر حفظ الصورة، يمكنك استخدام زر الطباعة أو حفظ PDF.',
      });
    } finally {
      setSavingImage(false);
    }
  }

  function handlePrintPdf() {
    if (isPreview) {
      setActionNotice({
        type: 'success',
        text: 'زر الطباعة / حفظ PDF يعمل تلقائياً في صفحة البطاقة الفعلية للمواطن.',
      });
      return;
    }
    window.print();
  }

  async function handleShareCard() {
    const shareUrl = isPreview
      ? `${window.location.origin}/card/${card.id}`
      : window.location.href;
    const shareTitle = `بطاقة متابعة الطلب — ${headerTitle}`;
    const shareText = `بطاقة الاستعلام الرقمية من ${headerTitle} باسم: ${card.citizenName}`;

    if (
      !isPreview &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function'
    ) {
      try {
        await navigator.share({
          title: shareTitle,
          text: shareText,
          url: shareUrl,
        });
        setActionNotice({
          type: 'success',
          text: 'تمت مشاركة رابط البطاقة الرقمية بنجاح.',
        });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
      }
    }

    const copied = await copyTextToClipboard(shareUrl);
    if (copied) {
      setActionNotice({
        type: 'success',
        text: isPreview
          ? 'تم نسخ رابط المعاينة بنجاح (في الإرسال الفعلي يُنسخ رابط بطاقة المواطن).'
          : 'تم نسخ رابط البطاقة الرقمية بنجاح، يمكنك إرساله أو حفظه مباشرة.',
      });
    } else {
      setActionNotice({
        type: 'error',
        text: 'تعذر نسخ الرابط تلقائياً، يرجى نسخ الرابط من شريط العنوان في المتصفح.',
      });
    }
  }

  return (
    <div className="space-y-4 print:space-y-0">
      {/* Themed Digital Card Sheet */}
      <article
        className={`digital-card-sheet bg-white overflow-hidden print:shadow-none print:rounded-none ${
          isModern
            ? 'rounded-3xl shadow-md border'
            : isCompact
              ? 'rounded-xl shadow-sm border border-slate-200'
              : 'rounded-2xl shadow-sm border border-slate-200'
        }`}
        style={isModern ? { borderColor: hexToRgba(primaryColor, 0.22) } : undefined}
      >
        {/* Header Masthead */}
        {isCompact ? (
          <header className="bg-white border-b border-slate-200">
            <div className="h-1.5 w-full flex">
              <div className="w-3/4 h-full" style={{ backgroundColor: primaryColor }} />
              <div className="w-1/4 h-full" style={{ backgroundColor: secondaryColor }} />
            </div>
            <div className="px-5 py-4 sm:px-6 sm:py-5 flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <p className="text-xs font-semibold" style={{ color: primaryColor }}>
                  {headerSubtitle}
                </p>
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-950">
                  {headerTitle}
                </h1>
                <div className="pt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                  <span className="tabular-nums">
                    تاريخ الإصدار: {formatArabicIssuedDate(card.issuedAt)}
                  </span>
                  {card.citizenReferenceId && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span
                        dir="ltr"
                        className="font-mono font-semibold"
                        style={{ color: primaryColor }}
                      >
                        {card.citizenReferenceId}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div
                className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                style={{
                  backgroundColor: hexToRgba(primaryColor, 0.09),
                  color: primaryColor,
                }}
              >
                <ShieldCheck className="w-5 h-5" />
              </div>
            </div>
          </header>
        ) : (
          <header
            className={`px-6 py-6 sm:px-8 sm:py-7 border-b-4 ${
              lightTextOnPrimary ? 'text-white' : 'text-slate-950'
            }`}
            style={{
              background: isModern ? modernHeaderBg : primaryColor,
              borderBottomColor: secondaryColor,
            }}
          >
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1.5 min-w-0">
                <p
                  className={`text-xs sm:text-sm font-medium ${
                    lightTextOnPrimary ? 'text-white/85' : 'text-slate-900/75'
                  }`}
                >
                  {headerSubtitle}
                </p>
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight">{headerTitle}</h1>
              </div>
              <div
                className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border"
                style={{
                  backgroundColor: lightTextOnPrimary
                    ? 'rgba(255, 255, 255, 0.12)'
                    : 'rgba(15, 23, 42, 0.08)',
                  borderColor: lightTextOnPrimary
                    ? 'rgba(255, 255, 255, 0.22)'
                    : 'rgba(15, 23, 42, 0.15)',
                }}
              >
                <ShieldCheck className="w-6 h-6" />
              </div>
            </div>

            <div
              className="mt-5 pt-3.5 border-t flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm"
              style={{
                borderTopColor: lightTextOnPrimary
                  ? 'rgba(255, 255, 255, 0.2)'
                  : 'rgba(15, 23, 42, 0.15)',
              }}
            >
              <span
                className={`tabular-nums ${
                  lightTextOnPrimary ? 'text-white/90' : 'text-slate-900/80'
                }`}
              >
                تاريخ الإصدار: {formatArabicIssuedDate(card.issuedAt)}
              </span>
              {card.citizenReferenceId && (
                <span dir="ltr" className="font-mono font-semibold tracking-wide">
                  {card.citizenReferenceId}
                </span>
              )}
            </div>
          </header>
        )}

        {/* Verified Citizen Identity Summary */}
        {showCitizenName && (
          <section
            className={`border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
              isCompact ? 'px-5 py-3.5 sm:px-6' : 'px-6 py-5 sm:px-8'
            }`}
            style={{
              backgroundColor: isModern ? hexToRgba(primaryColor, 0.04) : '#f8fafc',
            }}
          >
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-500">{citizenNameLabel}</p>
              <h2
                className={`font-bold text-slate-950 mt-0.5 break-words ${
                  isCompact ? 'text-lg sm:text-xl' : 'text-xl sm:text-2xl'
                }`}
              >
                {card.citizenName}
              </h2>
            </div>
            <div
              className="text-xs sm:text-sm font-semibold tabular-nums shrink-0"
              style={{ color: primaryColor }}
            >
              {card.totalRequests === 1
                ? 'طلب واحد مسجّل'
                : `${card.totalRequests} طلبات مسجّلة`}
            </div>
          </section>
        )}

        {/* Allowed Citizen-Only Request Details */}
        <div
          className={
            isCompact
              ? 'px-5 py-4 sm:px-6 sm:py-5 space-y-4'
              : 'px-6 py-6 sm:px-8 sm:py-7 space-y-5'
          }
        >
          {card.items.map((item, idx) => (
            <section
              key={`${item.kind}-${idx}`}
              className={`border overflow-hidden bg-white ${
                isModern ? 'rounded-2xl shadow-xs' : 'rounded-xl'
              }`}
              style={{
                borderColor: isModern ? hexToRgba(primaryColor, 0.2) : '#e2e8f0',
              }}
            >
              <div
                className={`border-b border-slate-200 flex items-start justify-between gap-3 ${
                  isCompact ? 'px-4 py-3' : 'px-5 py-4'
                }`}
                style={{
                  backgroundColor: isModern ? hexToRgba(primaryColor, 0.03) : '#f8fafc',
                }}
              >
                <div className="min-w-0 space-y-0.5">
                  <div
                    className="flex items-center gap-2 text-xs font-semibold"
                    style={{ color: primaryColor }}
                  >
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {card.items.length > 1
                        ? `${idx + 1}. ${item.categoryLabel}`
                        : item.categoryLabel}
                    </span>
                  </div>
                  <h3
                    className={`font-bold text-slate-900 leading-snug ${
                      isCompact ? 'text-sm sm:text-base' : 'text-base sm:text-lg'
                    }`}
                  >
                    {item.title}
                  </h3>
                </div>
              </div>

              <dl className="divide-y divide-slate-200/90">
                {item.publicDetails.map((detail, detailIdx) => (
                  <div
                    key={`${detail.label}-${detailIdx}`}
                    className={`grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-4 items-baseline ${
                      isCompact ? 'px-4 py-2.5' : 'px-5 py-3.5'
                    }`}
                  >
                    <dt className="sm:col-span-4 text-xs sm:text-sm font-medium text-slate-500">
                      {detail.label}
                    </dt>
                    <dd className="sm:col-span-8 text-sm font-semibold text-slate-900 leading-relaxed tabular-nums break-words">
                      {detail.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}

          {/* Warm Official Closing Message */}
          <section
            className={`border ${
              isModern ? 'rounded-2xl' : 'rounded-xl'
            } ${isCompact ? 'px-4 py-3.5' : 'px-5 py-4 sm:px-6 sm:py-5'}`}
            style={{
              backgroundColor: hexToRgba(primaryColor, 0.05),
              borderColor: hexToRgba(primaryColor, 0.22),
            }}
          >
            <p
              className={`leading-relaxed font-medium ${
                isCompact ? 'text-xs sm:text-sm' : 'text-sm sm:text-base'
              }`}
              style={{ color: mixHexColors(primaryColor, '#0f172a', 0.4) }}
            >
              {card.closingMessage}
            </p>
          </section>
        </div>

        {/* Official Office Address & Hours Footer */}
        {showOfficeFooter && (
          <footer
            className={`bg-slate-50 border-t border-slate-200 space-y-2 text-xs sm:text-sm text-slate-700 ${
              isCompact ? 'px-5 py-4 sm:px-6' : 'px-6 py-5 sm:px-8 sm:py-6'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <MapPin
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: primaryColor }}
              />
              <span className="leading-relaxed">
                <strong className="font-semibold text-slate-900">عنوان المكتب: </strong>
                {card.officeAddress}
              </span>
            </div>
            <div className="flex items-start gap-2.5">
              <Clock
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: primaryColor }}
              />
              <span className="leading-relaxed tabular-nums">
                <strong className="font-semibold text-slate-900">أوقات التواجد: </strong>
                {card.officeHours}
              </span>
            </div>
          </footer>
        )}
      </article>

      {/* Interactive Card Actions (Hidden in Print / PDF) */}
      <div className="print:hidden space-y-2.5">
        {actionNotice && (
          <div
            role="status"
            className={`rounded-xl border px-4 py-2.5 text-xs sm:text-sm flex items-center gap-2 ${
              actionNotice.type === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            {actionNotice.type === 'success' && <Check className="w-4 h-4 shrink-0" />}
            <span>{actionNotice.text}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <button
            type="button"
            onClick={handleSavePng}
            disabled={savingImage}
            className="min-h-11 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-opacity hover:opacity-92 disabled:opacity-60 cursor-pointer"
            style={{
              backgroundColor: primaryColor,
              color: lightTextOnPrimary ? '#ffffff' : '#0f172a',
            }}
          >
            <Download className="w-4 h-4 shrink-0" />
            <span>{savingImage ? 'جاري التجهيز...' : 'حفظ كصورة (PNG)'}</span>
          </button>

          <button
            type="button"
            onClick={handlePrintPdf}
            className="min-h-11 px-4 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-slate-900 text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Printer className="w-4 h-4 shrink-0 text-slate-700" />
            <span>طباعة / PDF</span>
          </button>

          <button
            type="button"
            onClick={handleShareCard}
            className="min-h-11 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Share2 className="w-4 h-4 shrink-0" />
            <span>مشاركة</span>
          </button>
        </div>
      </div>
    </div>
  );
}
