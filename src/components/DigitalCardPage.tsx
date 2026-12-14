import { useEffect, useState } from 'react';
import { Clock, MapPin, ShieldCheck } from 'lucide-react';
import { ApiError, fetchDigitalCard } from '../lib/api';
import type { DigitalInquiryCard } from '../types';
import { DigitalCardView } from './DigitalCardView';

interface DigitalCardPageProps {
  cardId: string;
}

export function DigitalCardPage({ cardId }: DigitalCardPageProps) {
  const [card, setCard] = useState<DigitalInquiryCard | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMessage(null);

    fetchDigitalCard(cardId)
      .then((res) => {
        if (!cancelled) {
          setCard(res.card);
          document.title = `بطاقة متابعة الطلب — ${res.card.headerTitle || res.card.officeName}`;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(
            err instanceof ApiError
              ? err.message
              : 'تعذر تحميل البطاقة الرقمية حالياً. يرجى المحاولة بعد قليل.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [cardId]);

  return (
    <div
      dir="rtl"
      className="min-h-screen bg-slate-100 text-slate-900 py-6 px-4 sm:py-10 sm:px-6 print:bg-white print:p-0"
    >
      <div className="max-w-2xl mx-auto print:max-w-none">
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
            <div className="h-36 bg-emerald-950/90 animate-pulse" />
            <div className="p-6 sm:p-8 space-y-5">
              <div className="h-7 w-2/3 bg-slate-200 rounded animate-pulse" />
              <div className="h-28 bg-slate-100 rounded-xl animate-pulse" />
              <div className="h-20 bg-slate-100 rounded-xl animate-pulse" />
            </div>
          </div>
        ) : errorMessage || !card ? (
          <main className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
            <header className="bg-emerald-950 text-white px-6 py-7 border-b-4 border-amber-600/80">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-emerald-900/90 border border-emerald-700/60 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-5 h-5 text-emerald-100" />
                </div>
                <div>
                  <p className="text-xs text-emerald-200 font-medium">بطاقة استعلام رقمية رسمية</p>
                  <h1 className="text-xl font-bold tracking-tight mt-0.5">
                    مكتب النائب علا الناشي
                  </h1>
                </div>
              </div>
            </header>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="space-y-2">
                <h2 className="text-lg font-bold text-slate-900">البطاقة غير متاحة حالياً</h2>
                <p className="text-sm text-slate-600 leading-relaxed">
                  {errorMessage || 'تعذر العثور على هذه البطاقة أو انتهت صلاحيتها.'}
                </p>
                <p className="text-sm text-slate-600 leading-relaxed">
                  يمكنك إعادة الاستعلام عن معاملتك عبر واتساب المكتب بكتابة اسمك الثلاثي الكامل
                  لإصدار بطاقة رقمية محدثة فوراً.
                </p>
              </div>

              <div className="pt-5 border-t border-slate-200 space-y-2.5 text-sm text-slate-700">
                <div className="flex items-start gap-2.5">
                  <MapPin className="w-4 h-4 text-emerald-800 shrink-0 mt-1" />
                  <span>الناصرية – حي الشموخ، مقابل مجمع تينا السكني</span>
                </div>
                <div className="flex items-start gap-2.5">
                  <Clock className="w-4 h-4 text-emerald-800 shrink-0 mt-1" />
                  <span className="tabular-nums">
                    يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً
                  </span>
                </div>
              </div>
            </div>
          </main>
        ) : (
          <DigitalCardView card={card} />
        )}
      </div>
    </div>
  );
}
