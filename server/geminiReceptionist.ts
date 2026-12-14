import { GoogleGenAI, Type } from '@google/genai';
import { renderDigitalCardPngBuffer } from './cardImageRenderer.ts';
import { getConfig } from './configStore.ts';
import {
  createDigitalInquiryCard,
  renderWhatsAppCardReply,
} from './digitalCardStore.ts';
import {
  extractCitizenIdsFromText,
  extractPhonesFromText,
  formatAllowedCitizenReport,
  lookupCitizenInGoogleSheets,
  normalizeArabicText,
  normalizeCanonicalPhone,
  normalizeCitizenId,
  splitCanonicalNameTokens,
} from './googleSheetsLookup.ts';
import type { AppConfig, CitizenLookupBundle, MpPresenceStatus } from './types.ts';

interface ChatTurn {
  role: 'user' | 'model';
  text: string;
}

interface ConversationMemory {
  turns: ChatTurn[];
  updatedAt: number;
  // Set ONLY when the citizen explicitly asked about their transaction and the office asked for their full triple name
  awaitingTransactionNameUntil?: number;
}

interface StructuredGeminiOutput {
  wantsRecordLookup: boolean;
  isSocialWelfareQuestion: boolean;
  isOtherOfficeQuestion: boolean;
  otherOfficeName: string;
  isUnclearAudio: boolean;
  extractedName: string;
  extractedCitizenId: string;
  extractedPhone: string;
  transcript: string;
  reply: string;
}

export interface ReceptionistResult {
  reply: string;
  recordsFound: number;
  lookup: CitizenLookupBundle;
  formattedReport: string;
  responseMode: 'instant_ram' | 'gemini_fast' | 'fallback';
  transcript?: string;
  cardId?: string;
  cardImageBuffer?: Buffer;
}

const GEMINI_FAST_MODEL = 'gemini-2.5-flash';
const GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

const conversationCache = new Map<string, ConversationMemory>();
const MEMORY_TTL_MS = 30 * 60 * 1000;
const AWAITING_NAME_TTL_MS = 5 * 60 * 1000;
const MAX_TURNS = 8;
const GEMINI_TEXT_TIMEOUT_MS = 9000;
const GEMINI_AUDIO_TIMEOUT_MS = 14000;
const MAX_GEMINI_ATTEMPTS = 2;
const GEMINI_RATE_LIMIT_COOLDOWN_MS = 20 * 1000;

let cachedAi: GoogleGenAI | null = null;
let cachedApiKey = '';
let geminiRateLimitedUntil = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const lower = msg.toLowerCase();
  const status =
    (err as { status?: number; code?: number } | null)?.status ??
    (err as { status?: number; code?: number } | null)?.code;
  return (
    status === 429 ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  );
}

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('متغير البيئة GEMINI_API_KEY غير مضبوط على الخادم.');
  }
  if (cachedAi && cachedApiKey === apiKey) {
    return cachedAi;
  }
  cachedAi = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  cachedApiKey = apiKey;
  return cachedAi;
}

function cleanupOldConversations(): void {
  const now = Date.now();
  for (const [key, value] of conversationCache.entries()) {
    if (now - value.updatedAt > MEMORY_TTL_MS) {
      conversationCache.delete(key);
    }
  }
}

function isAwaitingTransactionName(chatId: string): boolean {
  const mem = conversationCache.get(chatId);
  return Boolean(mem?.awaitingTransactionNameUntil && mem.awaitingTransactionNameUntil > Date.now());
}

function setAwaitingTransactionName(chatId: string, active: boolean): void {
  const existing = conversationCache.get(chatId);
  if (existing) {
    existing.awaitingTransactionNameUntil = active ? Date.now() + AWAITING_NAME_TTL_MS : undefined;
    existing.updatedAt = Date.now();
  } else if (active) {
    conversationCache.set(chatId, {
      turns: [],
      updatedAt: Date.now(),
      awaitingTransactionNameUntil: Date.now() + AWAITING_NAME_TTL_MS,
    });
  }
}

function getOfficeAddress(config: AppConfig): string {
  return config.officeInfo.address?.trim() || 'الناصرية – حي الشموخ، مقابل مجمع تينا السكني';
}

function getOfficeHours(config: AppConfig): string {
  return (
    config.officeInfo.workingHours?.trim() ||
    'يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً'
  );
}

function getOfficeName(config: AppConfig): string {
  const configured = config.officeInfo.officeName?.trim();
  if (!configured || configured === 'مكتب النائب علا الناشي') {
    return 'مكتب النائب علا الناشي في الناصرية';
  }
  return configured;
}

function getPresenceDescription(status: MpPresenceStatus): string {
  switch (status) {
    case 'present':
      return 'الست النائب علا الناشي متواجدة حالياً في المكتب في الناصرية.';
    case 'absent':
      return 'الست النائب علا الناشي غير متواجدة حالياً في المكتب.';
    case 'baghdad':
      return 'الست النائب علا الناشي غير متواجدة حالياً في الناصرية لالتزامات مجلس النواب في بغداد.';
    case 'delegated':
      return 'الست النائب علا الناشي غير متواجدة حالياً في المكتب، والمكتب مفتوح لاستقبال المراجعين والطلبات.';
  }
}

function isMpNameReference(name: string): boolean {
  const norm = normalizeArabicText(name);
  if (!norm) return false;
  return (
    norm === 'علا الناشي' ||
    norm === 'الست علا الناشي' ||
    norm === 'النائب علا الناشي' ||
    norm === 'الست النائب علا الناشي' ||
    norm.includes('علا الناشي')
  );
}

/**
 * Detects whether a message is strictly a greeting-only message (no actual question, request, or inquiry).
 * Exported for WhatsAppBotManager's "wait for 2nd message on new contacts" rule.
 */
export function isGreetingOnlyMessage(rawText: string): boolean {
  const norm = normalizeArabicText(rawText);
  if (!norm) return true;

  // Any digits (phone / ONA) or question mark means it's not a pure greeting
  if (/\d/.test(norm) || rawText.includes('؟') || rawText.includes('?')) {
    return false;
  }

  // If it asks about transactions, welfare, hours, address, or MP presence -> NOT greeting-only
  if (
    hasExplicitTransactionRequest(rawText) ||
    isSocialWelfareInquiry(rawText) ||
    /\b(وين|متى|شوكت|ساعه|دوام|عنوان|موقع|الشموخ|مقابله|النائب|الحجيه|علا|الناشي|طلب|معامله|اريد|ممكن|اكدر|استفسار|سؤال|مشكله|مساعده|مستمسكات)\b/.test(
      norm
    )
  ) {
    return false;
  }

  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 7) {
    return false;
  }

  const GREETING_WORDS = new Set([
    'السلام',
    'سلام',
    'عليكم',
    'ورحمه',
    'ورحمة',
    'الله',
    'وبركاته',
    'وعليكم',
    'مرحبا',
    'اهلا',
    'وسهلا',
    'بيكم',
    'بيك',
    'هلو',
    'هلوو',
    'هلا',
    'هلاو',
    'هلاوو',
    'ياهلا',
    'يا',
    'صباح',
    'مساء',
    'الخير',
    'النور',
    'الورد',
    'الفل',
    'شلونكم',
    'شلونك',
    'شلونج',
    'شخباركم',
    'شخبارك',
    'شكو',
    'ماكو',
    'تحياتي',
    'تحيه',
    'حياكم',
    'حياك',
    'بالخير',
    'يعطيكم',
    'العافيه',
    'عافيه',
    'قواكم',
    'اخي',
    'اخوي',
    'خويه',
    'استاذ',
    'ابو',
    'ام',
    'مكتب',
    'الغالين',
    'الغالي',
    'الطيبين',
    'hi',
    'hello',
    'hey',
    'salam',
    'assalamu',
    'alaikum',
  ]);

  let matchedCount = 0;
  for (const tok of tokens) {
    if (GREETING_WORDS.has(tok)) {
      matchedCount += 1;
    }
  }

  return matchedCount === tokens.length;
}

/**
 * Detects whether the citizen is asking about Social Welfare (الرعاية الاجتماعية)
 * or required documents for social welfare.
 * Rule 2: Social welfare is NOT linked in the system -> NEVER search Google Sheets for it.
 */
export function isSocialWelfareInquiry(rawText: string): boolean {
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;
  return (
    norm.includes('الرعايه') ||
    norm.includes('رعايه اجتماعيه') ||
    norm.includes('رعايه') ||
    norm.includes('الحمايه الاجتماعيه') ||
    norm.includes('حمايه اجتماعيه') ||
    norm.includes('شبكه الحمايه') ||
    norm.includes('الباحث الاجتماعي') ||
    norm.includes('راتب الرعايه') ||
    norm.includes('شمول الرعايه') ||
    norm.includes('بيان سنوي')
  );
}

/**
 * Detects whether the citizen states their transaction/request belongs to Suq Al-Shuyukh
 * or another office outside Nasiriyah.
 * Rule: NEVER search Nasiriyah Google Sheets for requests belonging to other offices;
 * politely redirect them to the office where they submitted their request.
 */
export function detectOtherOfficeInquiry(rawText: string): {
  isOtherOffice: boolean;
  officeLabel?: string;
} {
  const norm = normalizeArabicText(rawText);
  if (!norm) return { isOtherOffice: false };

  const SPECIFIC_OFFICES: Array<{ patterns: string[]; label: string }> = [
    {
      patterns: ['سوق الشيوخ', 'مكتب السوق', 'مكتب سوق', 'بسوق الشيوخ'],
      label: 'مكتب سوق الشيوخ',
    },
    {
      patterns: ['مكتب الشطره', 'بالشطره', 'في الشطره', 'طلب الشطره', 'معاملتي بالشطره', 'الشطره'],
      label: 'مكتب الشطرة',
    },
    {
      patterns: ['مكتب الرفاعي', 'بالرفاعي', 'في الرفاعي', 'الرفاعي'],
      label: 'مكتب الرفاعي',
    },
    {
      patterns: ['مكتب الغراف', 'بالغراف', 'في الغراف', 'الغراف'],
      label: 'مكتب الغراف',
    },
    {
      patterns: ['مكتب الجبايش', 'بالجبايش', 'في الجبايش', 'الجبايش', 'الچبايش', 'بالچبايش'],
      label: 'مكتب الجبايش',
    },
    {
      patterns: ['مكتب الاصلاح', 'بالاصلاح', 'قضاء الاصلاح'],
      label: 'مكتب الإصلاح',
    },
    {
      patterns: ['مكتب الفهود', 'بالفهود', 'في الفهود', 'قضاء الفهود'],
      label: 'مكتب الفهود',
    },
    {
      patterns: ['مكتب البطحاء', 'بالبطحاء', 'البطحاء', 'بالبطحه'],
      label: 'مكتب البطحاء',
    },
    {
      patterns: ['قلعه سكر', 'مكتب قلعه سكر'],
      label: 'مكتب قلعة سكر',
    },
    {
      patterns: ['سيد دخيل', 'مكتب سيد دخيل'],
      label: 'مكتب سيد دخيل',
    },
    {
      patterns: ['مكتب النصر', 'قضاء النصر', 'بالنصر'],
      label: 'مكتب النصر',
    },
    {
      patterns: ['مكتب الدوايه', 'بالدوايه', 'قضاء الدوايه'],
      label: 'مكتب الدواية',
    },
    {
      patterns: ['مكتب الفضيليه', 'بالفضيليه'],
      label: 'مكتب الفضيلية',
    },
  ];

  // Check if citizen explicitly mentions Suq Al-Shuyukh (always treat as other office)
  if (
    norm.includes('سوق الشيوخ') ||
    norm.includes('مكتب السوق') ||
    norm.includes('مكتب سوق')
  ) {
    return { isOtherOffice: true, officeLabel: 'مكتب سوق الشيوخ' };
  }

  // Check generic mentions of another office outside Nasiriyah
  const GENERIC_OTHER_OFFICE_PATTERNS = [
    'مكتب ثاني',
    'مكتب اخر',
    'مكتب آخر',
    'غير مكتب',
    'بغير مكتب',
    'في غير مكتب',
    'مو بمكتب الناصريه',
    'ليس بمكتب الناصريه',
    'غير مكتب الناصريه',
    'بقيه المكاتب',
    'المكاتب الاخرى',
  ];
  if (GENERIC_OTHER_OFFICE_PATTERNS.some((p) => norm.includes(p))) {
    return { isOtherOffice: true, officeLabel: 'المكتب الذي قدّمت فيه طلبك' };
  }

  // For other districts, require an office/request context so casual hometown mentions don't falsely trigger
  const hasRequestOrOfficeContext =
    norm.includes('مكتب') ||
    norm.includes('معامل') ||
    norm.includes('طلب') ||
    norm.includes('قدمت') ||
    norm.includes('مقدم') ||
    norm.includes('مراجعه') ||
    norm.includes('استفسار') ||
    norm.includes('استعلام') ||
    norm.includes('سجل');

  if (hasRequestOrOfficeContext) {
    for (const entry of SPECIFIC_OFFICES) {
      if (entry.patterns.some((p) => norm.includes(p))) {
        return { isOtherOffice: true, officeLabel: entry.label };
      }
    }
  }

  return { isOtherOffice: false };
}

/**
 * Rule 1: Detects EXPLICIT intent to inquire/search about a transaction or interview.
 * A casual name, PushName, or general chat MUST NEVER trigger a transaction search.
 */
export function hasExplicitTransactionRequest(rawText: string): boolean {
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;

  // Social welfare and other offices are NEVER searched in Nasiriyah Google Sheets
  if (isSocialWelfareInquiry(rawText) || detectOtherOfficeInquiry(rawText).isOtherOffice) {
    return false;
  }

  const EXPLICIT_PATTERNS = [
    'معاملتي',
    'معاملته',
    'معاملتها',
    'معامله',
    'المعامله',
    'معاملات',
    'طلبي',
    'طلبه',
    'طلبها',
    'طلب باسم',
    'عندي طلب',
    'مقدم طلب',
    'مقدمه طلب',
    'ابحث عن طلب',
    'ابحث عن معامل',
    'بحث عن طلب',
    'بحث عن معامل',
    'استفسار عن طلب',
    'استفسار عن معامل',
    'استفسر عن طلب',
    'استفسر عن معامل',
    'استعلام عن طلب',
    'استعلام عن معامل',
    'استعلم عن',
    'وين وصلت معامل',
    'وين وصل طلب',
    'وين صار طلب',
    'شنو صار على طلب',
    'شنو صار بطلب',
    'شنو صار بمعامل',
    'شنو صار على معامل',
    'اريد اشوف معامل',
    'اريد اشوف طلب',
    'شوفلي معامل',
    'شوفولي معامل',
    'شوفلي طلب',
    'شوفولي طلب',
    'شيكلي',
    'جيكلي',
    'چيكلي',
    'متابعه معامل',
    'متابعه طلب',
    'حاله الطلب',
    'حاله المعامل',
    'رقم الصادر',
    'تاريخ الصادر',
    'مقابلتي',
    'حجز مقابله',
    'موعد المقابله',
    'موعد مقابلتي',
    'الرقم التعريفي',
  ];

  return EXPLICIT_PATTERNS.some((pattern) => norm.includes(pattern));
}

const NON_NAME_WORDS = new Set([
  'السلام',
  'عليكم',
  'ورحمه',
  'الله',
  'وبركاته',
  'مرحبا',
  'اهلا',
  'وسهلا',
  'هلو',
  'هلا',
  'صباح',
  'مساء',
  'الخير',
  'اريد',
  'ابحث',
  'بحث',
  'عن',
  'على',
  'في',
  'من',
  'الى',
  'معامله',
  'معاملتي',
  'معاملته',
  'المعامله',
  'طلب',
  'طلبي',
  'الطلب',
  'استفسار',
  'استفسر',
  'استعلام',
  'استعلم',
  'متابعه',
  'حاله',
  'حالة',
  'اسمي',
  'باسم',
  'الاسم',
  'الثلاثي',
  'الرباعي',
  'الكامل',
  'هو',
  'هي',
  'انا',
  'اني',
  'ممكن',
  'لو',
  'سمحت',
  'سمحتوا',
  'تفضل',
  'تفضلوا',
  'وين',
  'وصلت',
  'وصل',
  'شنو',
  'صار',
  'اشوف',
  'شوفلي',
  'شوفولي',
  'شيكلي',
  'جيكلي',
  'رقم',
  'هاتف',
  'الهاتف',
  'تلفون',
  'موبايل',
  'مقابله',
  'مقابلتي',
  'المقابله',
  'مكتب',
  'النائب',
  'علا',
  'الناشي',
  'الست',
  'الحجيه',
  'اخي',
  'اختي',
  'استاذ',
  'شكرا',
  'جزيلا',
  'رحم',
  'والديك',
  'يرجى',
  'التحقق',
  'وزاره',
  'الوزاره',
  'جهه',
  'الجهه',
  'مديريه',
  'المديريه',
  'دائره',
  'الدائره',
  'نوع',
  'بخصوص',
  'تعيين',
  'نقل',
  'خدمات',
  'كتاب',
  'موضوع',
  'شكوى',
  'شكوه',
  'مناشده',
]);

function sanitizeExtractedName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\p{L}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const words = cleaned.split(' ').filter((w) => w.length >= 2);
  const filtered: string[] = [];

  for (const w of words) {
    const norm = normalizeArabicText(w);
    if (NON_NAME_WORDS.has(norm)) {
      if (filtered.length >= 2) break;
      continue;
    }
    filtered.push(w);
    if (filtered.length >= 5) break;
  }

  const candidate = filtered.join(' ').trim();
  if (!candidate || isMpNameReference(candidate)) return '';
  return candidate;
}

/**
 * Extracts a candidate name directly after explicit cues like "اسمي ..." or "باسم ..."
 */
function extractNameAfterExplicitCue(rawMessage: string): string {
  const match = rawMessage.match(/(?:اسمي|باسم|الاسم(?:\s+الثلاثي|\s+الرباعي|\s+الكامل)?)\s*[:：\-]?\s*([\u0600-\u06FF\s]{3,80})/);
  if (!match?.[1]) return '';
  return sanitizeExtractedName(match[1]);
}

function isPureNameReplyCandidate(rawMessage: string): string {
  if (/\d/.test(rawMessage) || rawMessage.includes('؟') || rawMessage.includes('?')) {
    return '';
  }
  const cleaned = rawMessage
    .replace(/[^\p{L}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const words = cleaned.split(' ').filter((w) => w.length >= 2);
  if (words.length < 1 || words.length > 6) return '';

  // Reject if all words are non-name words or if it contains common question verbs
  const norm = normalizeArabicText(cleaned);
  if (
    /\b(وين|متى|شوكت|ليش|شلون|بيش|شكد|كم|هل|اريد|ممكن|اكدر|دوام|عنوان|رعايه|مستمسكات|النائب|الحجيه|علا|الناشي)\b/.test(
      norm
    )
  ) {
    return '';
  }

  return sanitizeExtractedName(cleaned);
}

/**
 * Strictly enforces office identity & Arabic spelling hygiene:
 * Removes any accidental "مساعد" / "موظف" / "بوت" / AI references and fixes common typos
 * so every outgoing reply speaks cleanly on behalf of "مكتب النائب علا الناشي في الناصرية".
 */
function enforceOfficePersonaSanitizer(text: string, config: AppConfig): string {
  const officeName = getOfficeName(config);
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/وياك\s+مساعد\s+مكتب\s+النائب\s+علا\s+الناشي(?:\s+في\s+الناصرية)?/g, `وياك ${officeName}`)
    .replace(/أنا\s+مساعد\s+مكتب\s+النائب\s+علا\s+الناشي(?:\s+في\s+الناصرية)?/g, `وياك ${officeName}`)
    .replace(/انا\s+مساعد\s+مكتب\s+النائب\s+علا\s+الناشي(?:\s+في\s+الناصرية)?/g, `وياك ${officeName}`)
    .replace(/مساعد\s+مكتب\s+النائب\s+علا\s+الناشي(?:\s+في\s+الناصرية)?/g, officeName)
    .replace(/مساعد\s+النائب\s+علا\s+الناشي/g, officeName)
    .replace(/مساعد\s+النائب/g, officeName)
    .replace(/مساعد\s+المكتب/g, officeName)
    .replace(/أنا\s+المساعد/g, `وياك ${officeName}`)
    .replace(/انا\s+المساعد/g, `وياك ${officeName}`)
    .replace(/أنا\s+موظف\s+استعلامات/g, `وياك ${officeName}`)
    .replace(/انا\s+موظف\s+استعلامات/g, `وياك ${officeName}`)
    .replace(/أنا\s+موظف\s+في\s+مكتب/g, 'وياك مكتب')
    .replace(/انا\s+موظف\s+في\s+مكتب/g, 'وياك مكتب')
    .replace(/أنا\s+موظف/g, `وياك ${officeName}`)
    .replace(/انا\s+موظف/g, `وياك ${officeName}`)
    .replace(/موظف\s+استعلامات/g, officeName)
    .replace(/موضف/g, 'موظف')
    .replace(/تضهر/g, 'تظهر')
    .replace(/يضهر/g, 'يظهر')
    .replace(/انشاء\s+الله/g, 'إن شاء الله')
    .replace(/إنشاء\s+الله/g, 'إن شاء الله')
    .replace(/انشالله/g, 'إن شاء الله')
    .trim();
}

// --- Warm, Natural, Remote-First Iraqi Office Reply Templates ---

function buildLastResortVisitClosing(config: AppConfig): string {
  return `في حال رغبتكم بمتابعة أدق أو فتح طلب جديد، يسعدنا تشريفكم لمقر المكتب في ${getOfficeAddress(config)}، ${getOfficeHours(config)}.`;
}

function buildWelcomeReply(config: AppConfig, rawMessage = ''): string {
  const officeName = getOfficeName(config);
  const norm = normalizeArabicText(rawMessage);
  if (norm.includes('سلام') || norm.includes('السلام')) {
    return `وعليكم السلام ورحمة الله وبركاته، أهلاً وسهلاً بك وياك ${officeName}، تفضل إحنا بخدمتك بكل سرور، شلون نكدر نساعدك اليوم؟`;
  }
  if (norm.includes('صباح')) {
    return `صباح النور والسرور، أهلاً وسهلاً بك وياك ${officeName}، تفضل إحنا بخدمتك بكل رحابة صدر، شلون نكدر نساعدك اليوم؟`;
  }
  if (norm.includes('مساء')) {
    return `مساء النور والسرور، أهلاً وسهلاً بك وياك ${officeName}، تفضل إحنا بخدمتك بكل رحابة صدر، شلون نكدر نساعدك اليوم؟`;
  }
  return `أهلاً وسهلاً بك، وياك ${officeName}، تفضل إحنا بخدمتك بكل سرور، شلون نكدر نساعدك اليوم؟`;
}

function buildOtherOfficeRedirectReply(
  officeLabel: string | undefined,
  config: AppConfig
): string {
  const officeName = getOfficeName(config);
  const targetOffice = officeLabel?.trim() || 'المكتب الذي قدّمت فيه طلبك';
  const targetClause =
    targetOffice === 'المكتب الذي قدّمت فيه طلبك'
      ? 'في مكتب آخر خارج مكتب الناصرية'
      : `في ${targetOffice}`;

  return [
    `أهلاً وسهلاً بك، وياك ${officeName}.`,
    `بخصوص الطلبات والمعاملات المقدَّمة ${targetClause}، يُرجى متابعتها مع ${targetOffice} مباشرةً حتى تحصل على المعلومة الدقيقة لطلبك، لأن السجلات المتوفرة لدينا هنا تخص مكتب الناصرية في محافظة ذي قار فقط.`,
    `وإذا كان لديك أي استفسار عام أو استشارة إدارية أو طلب يخص مكتب الناصرية، تفضل اكتبه هنا بالمحادثة وبخدمتك بكل سرور بدون ما تتعنى.`,
  ].join('\n');
}

function buildAskTripleNameReply(config: AppConfig, gaveIncompleteName = false): string {
  const officeName = getOfficeName(config);
  if (gaveIncompleteName) {
    return [
      `أهلاً وسهلاً بك، وياك ${officeName}.`,
      `الاسم المرسل غير مكتمل حالياً، وحفاظاً على خصوصية بياناتك ومنعاً لأي تشابه بين الأسماء، يُرجى تزويدنا بالاسم الثلاثي أو الرباعي الكامل كما هو مسجّل في الطلب (مثال: أحمد علي حسين) مع ذكر نوع المعاملة والجهة أو الوزارة، حتى نبحث لك عنها فوراً ونبلغك بالنتيجة هنا بدون ما تتعنى.`,
    ].join('\n');
  }
  return [
    `أهلاً وسهلاً بك، وياك ${officeName}، وتأمر أمر.`,
    `حتى نبحث لك عن معاملتك في سجلات المكتب ونبلغك بالنتيجة فوراً هنا بالمحادثة، يُرجى تزويدنا بالاسم الثلاثي أو الرباعي الكامل (مثال: أحمد علي حسين) مع ذكر نوع المعاملة والجهة أو الوزارة، وبخدمتك إن شاء الله.`,
  ].join('\n');
}

function buildNotFoundTripleNameReply(queryDesc: string, config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `بحثنا لك بدقة في سجلات المكتب عن الاسم (${queryDesc})، ولم يظهر لنا حالياً سجل مطابق له بنسبة تامة.`,
    `إذا تحب نتأكد مرة ثانية هنا قبل أن تتعنى، تقدر تتأكد من كتابة الاسم الثلاثي أو الرباعي بالضبط كما هو مسجّل بالطلب أو تزودنا برقم الهاتف المسجّل بالمعاملة أو الرقم التعريفي (ONA).`,
    buildLastResortVisitClosing(config),
  ].join('\n');
}

function buildPhoneNotFoundReply(phoneDisplay: string, config: AppConfig): string {
  const formattedPhone = phoneDisplay.startsWith('7') ? `0${phoneDisplay}` : phoneDisplay;
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `بحثنا لك في سجلات المكتب عن رقم الهاتف (${formattedPhone})، ولم يظهر لنا حالياً طلب مسجّل بهذا الرقم.`,
    `حتى نساعدك فوراً هنا بالمحادثة، يُرجى تزويدنا بالاسم الثلاثي أو الرباعي الكامل مع نوع المعاملة والجهة/الوزارة وسنبحث لك عنها مباشرةً إن شاء الله.`,
  ].join('\n');
}

function buildSocialWelfareReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `بخصوص الرعاية الاجتماعية، نودّ أن نوضح لك بلطف أنّ ملف الرعاية غير مربوط إلكترونياً حالياً في النظام، لذلك لا تتوفر متابعة آلية لأسماء الرعاية عبر هذه المحادثة.`,
    ``,
    `وحتى تكون صورتك واضحة بالكامل ومستعداً بجميع الأوراق بدون أي عناء، هذه هي المستمسكات الأساسية المطلوبة عادةً لمعاملات الرعاية الاجتماعية:`,
    `• البطاقة الوطنية الموحدة (أو هوية الأحوال المدنية وشهادة الجنسية) لجميع أفراد الأسرة.`,
    `• بطاقة السكن.`,
    `• البطاقة التموينية.`,
    `• المستمسكات الداعمة حسب الحالة (مثل شهادة الوفاة للأرامل، عقد الطلاق للمطلقات، التقرير الطبي لذوي الإعاقة أو الأمراض المزمنة، أو تأييد السكن عند الحاجة).`,
    ``,
    `إذا عندك أي سؤال عن أحد هذه المستمسكات أو آلية التقديم اكتبه هنا وبخدمتك بكل رحابة صدر، وعند جاهزية أصول المستمسكات لتسليمها رسمياً يسعدنا استقبالك في مقر المكتب (${getOfficeAddress(config)}، ${getOfficeHours(config)}).`,
  ].join('\n');
}

function buildComplaintIntakeReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}، اطمئن صوتك ومناشدتك محل اهتمام كامل لدينا.`,
    `حتى نرفع موضوعك بشكل مرتّب ودقيق إلى اللجنة المختصة في المكتب بدون ما تتعنى بالحضور، يُرجى تزويدنا هنا في المحادثة بالتفاصيل التالية:`,
    `• الاسم الثلاثي أو الرباعي الكامل.`,
    `• رقم الهاتف للتواصل.`,
    `• العنوان السكني (القضاء / الناحية / الحي).`,
    `• مختصر واضح للموضوع أو الشكوى والجهة المعنية.`,
    `وبمجرد إرسالها سنتابع رفعها للجنة المختصة بكل اهتمام إن شاء الله.`,
  ].join('\n');
}

function buildPoliteOfficeGuidanceReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}، إحنا بخدمتك بكل رحابة صدر.`,
    `اكتب لنا تفاصيل استفسارك أو طلبك هنا في المحادثة حتى نساعدك فوراً عن بُعد بدون ما تتعنى:`,
    `• إذا كنت تستفسر عن معاملة أو طلب مسجّل: اذكر لنا اسمك الثلاثي (أو الرباعي) ونوع المعاملة والجهة/الوزارة لنبحث لك عنها فوراً.`,
    `• إذا كان لديك استفسار عام أو سؤال عن آلية تقديم طلب والمستمسكات المطلوبة: وضّح لنا نوع الطلب وسنشرح لك كل الخطوات بالتفصيل هنا.`,
    `• وإذا كانت لديك شكوى أو مناشدة: اكتب تفاصيلها مع الاسم الكامل ورقم الهاتف والعنوان لنرفعها إلى اللجنة المختصة في المكتب.`,
  ].join('\n');
}

function buildVoiceFallbackReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `وصلت رسالتك الصوتية، لكن الصوت لم يكن واضحاً بما يكفي لفهم تفاصيلها بدقة.`,
    `يُرجى إعادة إرسال البصمة بصوت أوضح أو كتابة سؤالك نصاً هنا في المحادثة (مع ذكر الاسم الثلاثي أو الرباعي ونوع المعاملة والجهة إذا كنت تستفسر عن طلب) وبخدمتك فوراً إن شاء الله.`,
  ].join('\n');
}

function buildContextualFallbackReply(messageText: string, config: AppConfig): string {
  const otherOffice = detectOtherOfficeInquiry(messageText);
  if (otherOffice.isOtherOffice) {
    return buildOtherOfficeRedirectReply(otherOffice.officeLabel, config);
  }

  if (isSocialWelfareInquiry(messageText)) {
    return buildSocialWelfareReply(config);
  }

  if (isGreetingOnlyMessage(messageText)) {
    return buildWelcomeReply(config, messageText);
  }

  const norm = normalizeArabicText(messageText);

  const isComplaintOrAppeal =
    norm.includes('شكوى') ||
    norm.includes('شكوه') ||
    norm.includes('مناشده') ||
    norm.includes('مناشدة') ||
    norm.includes('تظلم') ||
    norm.includes('مظلوم') ||
    norm.includes('استغاثه') ||
    norm.includes('نناشد') ||
    norm.includes('اناشد') ||
    norm.includes('مشكله') ||
    norm.includes('مشكلة');

  if (isComplaintOrAppeal) {
    return buildComplaintIntakeReply(config);
  }

  const asksMpPresence =
    norm.includes('الست') ||
    norm.includes('الحجيه') ||
    norm.includes('حجيه') ||
    norm.includes('النائب') ||
    norm.includes('علا') ||
    norm.includes('الناشي') ||
    norm.includes('اقابل') ||
    norm.includes('مقابله');

  if (asksMpPresence) {
    const presenceLine =
      config.officeInfo.mpPresenceNote.trim() ||
      getPresenceDescription(config.officeInfo.mpPresenceStatus);
    return [
      `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
      presenceLine,
      `وإذا كان موضوعك يخص معاملة أو استفساراً أو مناشدة، تفضل اكتب تفاصيله هنا بالمحادثة حتى نساعدك أو نتابع لك الأمر عن بُعد بكل سرور بدون ما تتعنى.`,
    ].join('\n');
  }

  const asksAddress =
    norm.includes('عنوان') ||
    norm.includes('مكان') ||
    norm.includes('موقع') ||
    norm.includes('وين المكتب') ||
    norm.includes('وين مكتب') ||
    norm.includes('وين صاير') ||
    norm.includes('الشموخ');

  const asksHours =
    norm.includes('دوام') ||
    norm.includes('اوقات') ||
    norm.includes('ساعه') ||
    norm.includes('تفتحون') ||
    norm.includes('تعزلون') ||
    norm.includes('شوكت') ||
    norm.includes('متى') ||
    norm.includes('اجيكم');

  if (asksAddress || asksHours) {
    return [
      `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
      `• العنوان: ${getOfficeAddress(config)}.`,
      `• أوقات الدوام الرسمي: ${getOfficeHours(config)}.`,
      `وإذا تحب نساعدك أو نستعلم لك عن معاملتك أو نشرح لك المستمسكات المطلوبة هنا عبر الواتساب قبل ما تتعنى، تفضل وبخدمتك بكل سرور.`,
    ].join('\n');
  }

  if (
    norm.includes('مشكور') ||
    norm.includes('شكرا') ||
    norm.includes('رحم الله') ||
    norm.includes('تسلم') ||
    norm.includes('بارك الله')
  ) {
    return `حياك الله وبارك الله بك، تسلم على كلامك الطيب وإحنا دائماً بخدمتك في ${getOfficeName(config)}. إذا احتجت أي مساعدة ثانية لا تتردد بالتواصل معنا هنا.`;
  }

  return buildPoliteOfficeGuidanceReply(config);
}

/**
 * System Instruction enforcing:
 * - Warm Iraqi dialect (or simplified Modern Standard Arabic for formal queries) on behalf of مكتب النائب علا الناشي في الناصرية
 * - Strict "لا تقل راجعنا إلا كحل أخير" remote-first assistance rule
 * - Full remote help for transaction lookups, administrative consultations/document guides, and complaints/appeals intake
 * - In-person visit allowed ONLY in two strict cases
 * - Strict transaction privacy (100% triple name), Suq Al-Shuyukh / other-offices redirect, Social Welfare guidance, and spotless Arabic spelling.
 */
function buildSystemInstruction(config: AppConfig, awaitingNameNow: boolean): string {
  const activeDirectives = config.directives
    .filter((d) => d.enabled && d.content.trim().length > 0)
    .map((d, idx) => `${idx + 1}. [${d.title}]: ${d.content}`)
    .join('\n');

  const presenceSummary = getPresenceDescription(config.officeInfo.mpPresenceStatus);
  const presenceNote = config.officeInfo.mpPresenceNote.trim();
  const officeName = getOfficeName(config);
  const address = getOfficeAddress(config);
  const hours = getOfficeHours(config);

  return [
    `أنت المنسق الذكي الرسمي الذي يتحدث مباشرة بلسان "${officeName}" في محافظة ذي قار (${address}).`,
    `أوقات الدوام الرسمي للمكتب: ${hours}.`,
    ``,
    `1. الأريحية والترحيب والأسلوب والإملاء السليم (مهم جداً):`,
    `- تحدث بلهجة عراقية محترمة، دافئة، ومطمئنة (أو بفصحى عربية مبسطة وراقية إذا كان سؤال المواطن رسمياً).`,
    `- أشعر المواطن أن المكتب بخدمته وأن رسالته محل اهتمام وتقدير، وتجنّب تماماً الردود الجافة أو الآلية المختصرة.`,
    `- اجعل انتماءك لـ "${officeName}" واضحاً بشكل طبيعي ولطيف، وابدأ رد السلام بعبارة دافئة مثل: "وعليكم السلام ورحمة الله وبركاته، أهلاً وسهلاً بك وياك ${officeName}، تفضل إحنا بخدمتك بكل سرور، شلون نكدر نساعدك اليوم؟".`,
    `- عند التحيات الأخرى (مثل "مرحبا" أو "هلو") ابدأ برد دافئ مثل: "أهلاً وسهلاً بك، وياك ${officeName}، تفضل إحنا بخدمتك بكل سرور، شلون نكدر نساعدك اليوم؟".`,
    `- ممنوع الإشارة إلى كونك بوت أو ذكاء اصطناعي أو رد آلي، وممنوع ذكر أسماء أنظمة تقنية مثل Google Sheets أو Supabase، وممنوع استخدام رموز ماركداون أو نجوم مزدوجة (**).`,
    `- التزم التزاماً تاماً بالإملاء العربي الصحيح والخلو التام من أي أخطاء إملائية أو مطبعية (ضبط الهمزات والتاء المربوطة والضاد والظاء، مثل "تظهر" و"موظف" و"إن شاء الله" و"يُرجى").`,
    ``,
    `2. قاعدة "لا تقل راجعنا إلا كحل أخير" (قاعدة ذهبية صارمة جداً):`,
    `- يُمنع منعاً باتاً إخبار المواطن بـ "راجع المكتب" أو "تفضل بزيارتنا" أو "شرفنا بالمكتب" في بداية الحديث أو كإجابة سريعة!`,
    `- استنفد أولاً كل إمكانيات المساعدة عن بُعد عبر الواتساب بكل رحابة صدر:`,
    `  * إذا سأل عن معاملة أو طلب: اطلب منه اسمه الثلاثي (أو الرباعي) الكامل ونوع المعاملة والجهة/الوزارة للبحث عنها في سجلات المكتب وإعلامه بالنتيجة فوراً هنا في المحادثة.`,
    `  * إذا كان لديه استفسار عام، استشارة إدارية، أو سؤال عن آلية تقديم طلب: اشرح له الخطوات والمستمسكات المطلوبة بالتفصيل وبكل رحابة صدر هنا في المحادثة لكي لا يتعنى للمكتب دون فائدة.`,
    `  * إذا أرسل شكوى أو مناشدة: استمع له بتعاطف، طمئنه، واجمع منه التفاصيل الأساسية (الاسم الكامل، رقم الهاتف، العنوان، ومختصر الموضوع) لرفعها إلى اللجنة المختصة في المكتب.`,
    ``,
    `3. متى يُسمح بطلب المراجعة الحضورية؟ (في حالتين حصراً فقط):`,
    `- الحالة الأولى: إذا كانت المعاملة تتطلب توقيعاً شخصياً مباشراً، أو تسليم أصل مستمسك، أو استلام كتاب رسمي ورقي جاهز.`,
    `- الحالة الثانية: إذا تم البحث في قاعدة البيانات ولم يُعثر على أي سجل له رغم تزويدك بالاسم الكامل، وبعد محاولة مساعدته بكل الطرق الممكنة عن بُعد؛ عندها فقط اختم بلطف بالعبارة: "في حال رغبتكم بمتابعة أدق أو فتح طلب جديد، يسعدنا تشريفكم لمقر المكتب في حي الشموخ مقابل مجمع تينا السكني من الساعة 8 صباحاً وحتى 12 ظهراً."`,
    `- لا تكرر العنوان وأوقات الدوام في كل رسالة عادية؛ اذكرهما فقط إذا سأل المواطن عن العنوان/الدوام، أو عند تحقق إحدى الحالتين الحصريتين أعلاه.`,
    ``,
    `4. قاعدة معاملات سوق الشيوخ أو المكاتب الأخرى (مهم جداً):`,
    `- إذا ذكر المواطن أو أوضح أن طلبه أو معاملته في "سوق الشيوخ" أو في أي مكتب آخر غير مكتب الناصرية (مثل الشطرة أو الرفاعي أو الغراف أو الجبايش أو غيرها):`,
    `  * اجعل isOtherOfficeQuestion = true، وضع اسم المكتب في otherOfficeName، واجعل wantsRecordLookup = false دائماً (ممنوع البحث في بيانات مكتب الناصرية).`,
    `  * وجّهه بلطف ووضوح لمتابعة طلبه مع المكتب الذي قدّم فيه الطلب مباشرةً لأن سجلاتنا هنا تخص مكتب الناصرية فقط، مع الترحيب بمساعدته عن بُعد في أي استفسار عام يخص مكتب الناصرية.`,
    ``,
    `5. الدقة والأمانة وحماية بيانات المعاملات (قاعدة صارمة):`,
    `- اعتمد على بيانات قاعدة البيانات المرفقة فقط عند إعطاء حالة معاملة محددة، ولا تختلق أبداً حالة معاملة أو وعوداً غير مؤكدة.`,
    `- يُمنع منعاً باتاً جعل wantsRecordLookup = true لمجرد أن الشخص ذكر اسمه عرضاً أو كتب تحية أو شكوى أو حديثاً عادياً.`,
    `- اجعل wantsRecordLookup = true فقط إذا طلب المواطن صراحةً البحث أو الاستعلام عن معاملته أو طلبه أو مقابلته المسجّلة في مكتب الناصرية (مثل: "أريد أبحث عن طلبي اسمي..."، "شوفلي معاملتي اسمي..."، "وين وصل طلبي اسمي...")${
      awaitingNameNow
        ? '، أو إذا أرسل اسمه الثلاثي استجابةً لطلب المكتب السابق لاستكمال الاستعلام'
        : '، أو ذكر رقم تعريفي ONA مع طلب متابعة واضح'
    }.`,
    `- استخرج الاسم الكامل الصافي فقط من نص الرسالة في extractedName (ممنوع وضع اسم "علا الناشي" أو أي كلمات زائدة).`,
    `- إذا طلب الاستعلام عن معاملته بدون اسم أو باسم ثنائي/ناقص، اطلب منه بلطف كتابة الاسم الثلاثي أو الرباعي الكامل مع نوع المعاملة والجهة/الوزارة للبحث عنها فوراً هنا.`,
    ``,
    `6. ملف الرعاية الاجتماعية والمستمسكات:`,
    `- ملف الرعاية الاجتماعية غير مربوط حالياً بالنظام، وممنوع البحث عنه في المعاملات (اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false دائماً).`,
    `- وضّح ذلك بلطف واطمئنان، واشرح له بالتفصيل هنا في المحادثة جميع المستمسكات المطلوبة (البطاقة الوطنية الموحدة أو هوية الأحوال وشهادة الجنسية لجميع أفراد الأسرة، بطاقة السكن، البطاقة التموينية، والمستمسكات الداعمة حسب الحالة مثل شهادة الوفاة للأرامل أو عقد الطلاق للمطلقات أو التقرير الطبي لذوي الإعاقة) حتى لا يتعنى دون فائدة، وبيّن له أنه عند جاهزية أصول المستمسكات لتسليمها رسمياً يمكنه مراجعة مقر المكتب (${address}، ${hours}).`,
    ``,
    `7. تواجد الست النائب علا الناشي:`,
    `- لا تذكر حالة تواجد الست النائب علا الناشي تلقائياً إلا إذا سأل المواطن عنها أو عن مقابلتها.`,
    `- إذا سأل عنها، أخبره بلطف حسب الحالة المثبتة حالياً: ${presenceNote || presenceSummary} واعرض مساعدته عن بُعد هنا في المحادثة إن كان لديه طلب أو مناشدة.`,
    ``,
    `8. التوجيهات والأوامر الفعّالة من لوحة التحكم (افهم معناها وطبّقها بأسلوب طبيعي):`,
    config.customInstructions.trim() ? `- ${config.customInstructions.trim()}` : '',
    activeDirectives ? `${activeDirectives}` : '',
    ``,
    `9. للرسائل الصوتية (البصمات): ضع نصاً عربياً دقيقاً لما قاله المواطن في transcript؛ وإذا كان الصوت غير واضح أو مشوّشاً ولم يُفهم منه شيء اجعل isUnclearAudio = true. وللرسائل النصية اجعل transcript = "" و isUnclearAudio = false.`,
  ]
    .filter(Boolean)
    .join('\n');
}

function saveToMemory(chatId: string, userMsg: string, replyText: string): void {
  const existing = conversationCache.get(chatId);
  const updatedTurns: ChatTurn[] = [
    ...(existing?.turns ?? []),
    { role: 'user' as const, text: userMsg.trim().slice(0, 600) },
    { role: 'model' as const, text: replyText.slice(0, 1000) },
  ];
  conversationCache.set(chatId, {
    turns: updatedTurns.slice(-MAX_TURNS),
    updatedAt: Date.now(),
    awaitingTransactionNameUntil: existing?.awaitingTransactionNameUntil,
  });
}

function parseStructuredGeminiJson(rawText: string, config: AppConfig): StructuredGeminiOutput {
  const parsed = JSON.parse(rawText.trim()) as Partial<StructuredGeminiOutput>;
  const isSocialWelfareQuestion = parsed.isSocialWelfareQuestion === true;
  const isOtherOfficeQuestion = parsed.isOtherOfficeQuestion === true;
  const isUnclearAudio = parsed.isUnclearAudio === true;
  const otherOfficeName =
    typeof parsed.otherOfficeName === 'string' ? parsed.otherOfficeName.trim().slice(0, 80) : '';
  const wantsRecordLookup =
    !isSocialWelfareQuestion &&
    !isOtherOfficeQuestion &&
    !isUnclearAudio &&
    parsed.wantsRecordLookup === true;
  const extractedName =
    typeof parsed.extractedName === 'string' ? sanitizeExtractedName(parsed.extractedName) : '';
  const extractedCitizenId =
    typeof parsed.extractedCitizenId === 'string' && parsed.extractedCitizenId.trim()
      ? normalizeCitizenId(parsed.extractedCitizenId)
      : '';
  const extractedPhone =
    typeof parsed.extractedPhone === 'string' && parsed.extractedPhone.trim()
      ? normalizeCanonicalPhone(parsed.extractedPhone) ?? ''
      : '';
  const transcript = typeof parsed.transcript === 'string' ? parsed.transcript.trim() : '';
  const reply =
    typeof parsed.reply === 'string' && parsed.reply.trim().length > 0
      ? enforceOfficePersonaSanitizer(parsed.reply, config)
      : '';

  return {
    wantsRecordLookup,
    isSocialWelfareQuestion,
    isOtherOfficeQuestion,
    otherOfficeName,
    isUnclearAudio,
    extractedName,
    extractedCitizenId,
    extractedPhone,
    transcript,
    reply,
  };
}

const STRUCTURED_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    wantsRecordLookup: {
      type: Type.BOOLEAN,
      description:
        'true فقط إذا طلب المواطن صراحةً البحث أو الاستعلام عن معاملته أو مقابلته في مكتب الناصرية (أو أرسل اسمه استجابةً لطلب المكتب السابق)، و false تماماً في التحيات والرسائل العابرة والرعاية الاجتماعية والمكاتب الأخرى.',
    },
    isSocialWelfareQuestion: {
      type: Type.BOOLEAN,
      description:
        'true إذا كان السؤال يتعلق بملف الرعاية الاجتماعية أو شبكة الحماية الاجتماعية أو مستمسكاتها.',
    },
    isOtherOfficeQuestion: {
      type: Type.BOOLEAN,
      description:
        'true إذا ذكر المواطن أن طلبه أو معاملته في سوق الشيوخ أو أي مكتب آخر غير مكتب الناصرية.',
    },
    otherOfficeName: {
      type: Type.STRING,
      description:
        'اسم المكتب الآخر إن ذُكر (مثل: مكتب سوق الشيوخ أو مكتب الشطرة)، وإلا "".',
    },
    isUnclearAudio: {
      type: Type.BOOLEAN,
      description:
        'true فقط للرسائل الصوتية غير الواضحة أو المشوّشة أو الصامتة التي لم يُفهم مضمونها، وللرسائل النصية أو الصوت الواضح false.',
    },
    extractedName: {
      type: Type.STRING,
      description:
        'الاسم الكامل الصافي المستخرج من رسالة المواطن فقط عند طلبه البحث عن معاملة في مكتب الناصرية، وإلا "".',
    },
    extractedCitizenId: {
      type: Type.STRING,
      description: 'الرقم التعريفي الذي يبدأ بـ ONA إن ذُكر ضمن طلب استعلام، وإلا "".',
    },
    extractedPhone: {
      type: Type.STRING,
      description: 'رقم الهاتف المذكور نصاً داخل رسالة الاستعلام إن وجد، وإلا "".',
    },
    transcript: {
      type: Type.STRING,
      description:
        'للرسائل الصوتية فقط: نص ما قاله المواطن باللغة العربية بدقة، وللرسائل النصية "".',
    },
    reply: {
      type: Type.STRING,
      description:
        'الرد العراقي الودود والطبيعي والسليم إملائياً بلسان مكتب النائب علا الناشي في الناصرية (ممنوع كلمة مساعد أو موظف أو بوت).',
    },
  },
  required: [
    'wantsRecordLookup',
    'isSocialWelfareQuestion',
    'isOtherOfficeQuestion',
    'otherOfficeName',
    'isUnclearAudio',
    'extractedName',
    'extractedCitizenId',
    'extractedPhone',
    'transcript',
    'reply',
  ],
};

async function callGeminiOnce(params: {
  chatId: string;
  userParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }>;
  config: AppConfig;
  timeoutMs: number;
  awaitingNameNow: boolean;
}): Promise<StructuredGeminiOutput> {
  const ai = getGeminiClient();
  const systemInstruction = buildSystemInstruction(params.config, params.awaitingNameNow);
  const memory = conversationCache.get(params.chatId);
  const historyContents = (memory?.turns ?? []).map((t) => ({
    role: t.role,
    parts: [{ text: t.text }],
  }));

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error('GEMINI_TIMEOUT'));
    }, params.timeoutMs);
  });

  try {
    const response = await Promise.race([
      ai.models.generateContent({
        model: GEMINI_FAST_MODEL,
        contents: [
          ...historyContents,
          {
            role: 'user',
            parts: params.userParts,
          },
        ],
        config: {
          systemInstruction,
          thinkingConfig: {
            thinkingBudget: 0,
          },
          responseMimeType: 'application/json',
          responseSchema: STRUCTURED_RESPONSE_SCHEMA,
        },
      }),
      timeoutPromise,
    ]);

    return parseStructuredGeminiJson(response.text ?? '{}', params.config);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

async function callGeminiWithResilience(params: {
  chatId: string;
  userParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }>;
  config: AppConfig;
  timeoutMs: number;
  awaitingNameNow: boolean;
}): Promise<StructuredGeminiOutput> {
  if (Date.now() < geminiRateLimitedUntil) {
    throw new Error('GEMINI_RATE_LIMITED_COOLDOWN');
  }

  const deadline = Date.now() + params.timeoutMs;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 700) break;

    try {
      return await callGeminiOnce({
        chatId: params.chatId,
        userParts: params.userParts,
        config: params.config,
        timeoutMs: remainingMs,
        awaitingNameNow: params.awaitingNameNow,
      });
    } catch (err) {
      lastError = err;

      if (isRateLimitError(err)) {
        geminiRateLimitedUntil = Date.now() + GEMINI_RATE_LIMIT_COOLDOWN_MS;
        throw err;
      }

      if (err instanceof Error && err.message === 'GEMINI_TIMEOUT') {
        throw err;
      }

      if (attempt < MAX_GEMINI_ATTEMPTS && deadline - Date.now() > 1400) {
        await sleep(300 + Math.floor(Math.random() * 200));
      }
    }
  }

  throw lastError ?? new Error('GEMINI_UNAVAILABLE');
}

async function transcribeAudioWithFallbackModel(
  audioBase64: string,
  mimeType: string
): Promise<string> {
  if (Date.now() < geminiRateLimitedUntil) {
    throw new Error('GEMINI_RATE_LIMITED_COOLDOWN');
  }

  const ai = getGeminiClient();
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error('GEMINI_TRANSCRIBE_TIMEOUT'));
    }, 10000);
  });

  try {
    const response = await Promise.race([
      ai.models.generateContent({
        model: GEMINI_TRANSCRIBE_MODEL,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBase64,
              },
            },
            {
              text: 'انسخ كلام المتحدث باللغة العربية واللهجة العراقية بدقة وأمانة بدون إضافات.',
            },
          ],
        },
      }),
      timeoutPromise,
    ]);
    return (response.text ?? '').trim();
  } catch (err) {
    if (isRateLimitError(err)) {
      geminiRateLimitedUntil = Date.now() + GEMINI_RATE_LIMIT_COOLDOWN_MS;
    }
    throw err;
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

function buildEmptyLookup(): CitizenLookupBundle {
  return {
    configured: true,
    citizenName: null,
    citizenIds: [],
    matchedBy: 'none',
    transactions: [],
    interviews: [],
    extraRecords: [],
    registeredInInquiriesOnly: false,
    totalRequests: 0,
    sheetsChecked: [],
    warnings: [],
  };
}

/**
 * Executes a strict, 100%-exact-match Google Sheets lookup ONLY after explicit transaction intent is confirmed.
 * Enforces:
 * - Incomplete (< 3 word) names NEVER search -> politely asks for full triple name.
 * - 100% exact triple/full name match -> zero fuzzy/approximate leakage.
 * - Never falls back to WhatsApp PushName or unsolicited senderPhone lookup.
 */
async function executeVerifiedTransactionLookup(params: {
  chatId: string;
  nameQuery?: string;
  citizenIds?: string[];
  extraPhones?: string[];
  config: AppConfig;
}): Promise<{
  reply: string;
  recordsFound: number;
  lookup: CitizenLookupBundle;
  formattedReport: string;
  cardId?: string;
  cardImageBuffer?: Buffer;
}> {
  const { chatId, config } = params;
  const citizenIds = (params.citizenIds ?? []).filter(Boolean);
  const extraPhones = (params.extraPhones ?? []).filter(Boolean);
  const rawName = params.nameQuery?.trim() || '';
  const nameTokens = rawName ? splitCanonicalNameTokens(rawName) : [];

  // Rule 1: If no ONA ID and no explicit phone, strictly require at least 3 canonical words (الاسم الثلاثي الكامل)
  if (citizenIds.length === 0 && extraPhones.length === 0) {
    if (nameTokens.length === 0) {
      setAwaitingTransactionName(chatId, true);
      return {
        reply: buildAskTripleNameReply(config, false),
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
      };
    }
    if (nameTokens.length < 3) {
      setAwaitingTransactionName(chatId, true);
      return {
        reply: buildAskTripleNameReply(config, true),
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
      };
    }
  }

  // Only pass nameQuery if it has 3+ tokens (strict privacy)
  const verifiedNameQuery = nameTokens.length >= 3 ? rawName : undefined;

  const lookup = await lookupCitizenInGoogleSheets({
    citizenIds,
    extraPhones,
    nameQuery: verifiedNameQuery,
  });

  const formattedReport = formatAllowedCitizenReport(lookup);

  // Ambiguous triple name -> keep awaiting state for 4th name / phone, zero data leaked
  if (lookup.ambiguousMatch && formattedReport) {
    setAwaitingTransactionName(chatId, true);
    return {
      reply: formattedReport,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // Exact 100% match found -> generate lightweight PNG Digital Card directly for WhatsApp (no broken /card link!)
  if (lookup.totalRequests > 0 && formattedReport) {
    setAwaitingTransactionName(chatId, false);
    const card = createDigitalInquiryCard(lookup, config);
    const replyCaption = renderWhatsAppCardReply(lookup, card, config);
    let cardImageBuffer: Buffer | undefined;
    try {
      cardImageBuffer = renderDigitalCardPngBuffer(card);
    } catch {
      // Fall back gracefully to text reply if PNG generation encounters any runtime issue
      cardImageBuffer = undefined;
    }
    return {
      reply: replyCaption,
      recordsFound: lookup.totalRequests,
      lookup,
      formattedReport,
      cardId: card.id,
      cardImageBuffer,
    };
  }

  // Registered in inquiries directory only
  if (lookup.registeredInInquiriesOnly && formattedReport) {
    setAwaitingTransactionName(chatId, false);
    return {
      reply: `${formattedReport}\nإذا قدمت طلباً جديداً وتحب نتأكد منه هنا بالمحادثة، يمكنك تزويدنا بالرقم التعريفي (ONA) أو الاسم الرباعي ونوع المعاملة والجهة/الوزارة.\n${buildLastResortVisitClosing(config)}`,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // Not found -> clear awaiting state and inform politely with office address & hours (zero approximate names!)
  setAwaitingTransactionName(chatId, false);

  if (extraPhones.length > 0 && !verifiedNameQuery && citizenIds.length === 0) {
    return {
      reply: buildPhoneNotFoundReply(extraPhones[0]!, config),
      recordsFound: 0,
      lookup,
      formattedReport: '',
    };
  }

  const queryDesc = citizenIds[0] || verifiedNameQuery || extraPhones[0] || 'البيانات المرسلة';
  return {
    reply: buildNotFoundTripleNameReply(queryDesc, config),
    recordsFound: 0,
    lookup,
    formattedReport: '',
  };
}

/**
 * Text Message Entrypoint:
 * - Strictly enforces Privacy Rule 1 (no lookup on casual name / PushName; explicit inquiry + 100% triple name ONLY).
 * - Strictly enforces Social Welfare Rule 2 (never searches Sheets for welfare).
 * - Uses fast Gemini 2.5 Flash (thinkingBudget: 0) for natural Iraqi understanding & active dashboard directives.
 */
export async function generateReceptionistReply(params: {
  chatId: string;
  senderPhone?: string;
  senderPushName?: string;
  messageText: string;
  useMemory?: boolean;
}): Promise<ReceptionistResult> {
  cleanupOldConversations();
  const config = getConfig();
  const rawMessage = params.messageText.trim();
  const awaitingNameNow = isAwaitingTransactionName(params.chatId);

  // =========================================================================
  // GUARD 1: Pure greeting -> immediate warm Nasiriyah office welcome
  // =========================================================================
  if (isGreetingOnlyMessage(rawMessage)) {
    setAwaitingTransactionName(params.chatId, false);
    const welcome = buildWelcomeReply(config, rawMessage);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, welcome);
    return {
      reply: welcome,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'instant_ram',
    };
  }

  // =========================================================================
  // GUARD 2: Suq Al-Shuyukh / Other Offices -> NEVER search Nasiriyah Sheets
  // =========================================================================
  const otherOfficeCheck = detectOtherOfficeInquiry(rawMessage);
  if (otherOfficeCheck.isOtherOffice) {
    setAwaitingTransactionName(params.chatId, false);
    const redirectReply = buildOtherOfficeRedirectReply(otherOfficeCheck.officeLabel, config);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, redirectReply);
    return {
      reply: redirectReply,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'instant_ram',
    };
  }

  // =========================================================================
  // GUARD 3: Explicit Transaction Inquiry OR Follow-up Reply to "Write Triple Name"
  // (0ms RAM path — ZERO leakage on casual names or PushName!)
  // =========================================================================
  const explicitTxRequest = hasExplicitTransactionRequest(rawMessage);
  const welfareQuestion = isSocialWelfareInquiry(rawMessage);

  if (!welfareQuestion && (explicitTxRequest || awaitingNameNow)) {
    const regexIds = extractCitizenIdsFromText(rawMessage);
    const regexPhones = extractPhonesFromText(rawMessage);

    // Extract name strictly from explicit cue ("اسمي..." / "باسم...") OR from a direct name reply when awaitingNameNow
    const cueName = extractNameAfterExplicitCue(rawMessage);
    const directFollowupName = awaitingNameNow && !explicitTxRequest ? isPureNameReplyCandidate(rawMessage) : '';
    const candidateName = cueName || directFollowupName;

    if (candidateName || regexIds.length > 0 || regexPhones.length > 0) {
      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: candidateName || undefined,
        citizenIds: regexIds,
        extraPhones: regexPhones,
        config,
      });

      if (params.useMemory !== false) {
        saveToMemory(params.chatId, rawMessage, resolved.reply);
      }
      return {
        reply: resolved.reply,
        recordsFound: resolved.recordsFound,
        lookup: resolved.lookup,
        formattedReport: resolved.formattedReport,
        cardId: resolved.cardId,
        cardImageBuffer: resolved.cardImageBuffer,
        responseMode: 'instant_ram',
      };
    }

    // Citizen explicitly asked about their transaction without mentioning any name/ID/phone -> ask for full triple name immediately!
    if (explicitTxRequest) {
      setAwaitingTransactionName(params.chatId, true);
      const askReply = buildAskTripleNameReply(config, false);
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, askReply);
      return {
        reply: askReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'instant_ram',
      };
    }
  }

  // =========================================================================
  // CONTEXTUAL BRAIN: Gemini 2.5 Flash (Zero Thinking Latency)
  // Note: NEVER pass senderPushName so Gemini can NEVER leak/use WhatsApp profile names!
  // =========================================================================
  if (!isGeminiConfigured()) {
    const fallback = buildContextualFallbackReply(rawMessage, config);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, fallback);
    return {
      reply: fallback,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'fallback',
    };
  }

  try {
    const analysis = await callGeminiWithResilience({
      chatId: params.chatId,
      userParts: [{ text: rawMessage.slice(0, 1400) }],
      config,
      timeoutMs: GEMINI_TEXT_TIMEOUT_MS,
      awaitingNameNow,
    });

    // Hard Guard: Suq Al-Shuyukh or Other Office -> NEVER search Nasiriyah Sheets
    if (analysis.isOtherOfficeQuestion) {
      setAwaitingTransactionName(params.chatId, false);
      const redirectReply =
        analysis.reply ||
        buildOtherOfficeRedirectReply(analysis.otherOfficeName || undefined, config);
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, redirectReply);
      return {
        reply: redirectReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
      };
    }

    // Hard Guard: Social welfare NEVER queries Google Sheets
    if (welfareQuestion || analysis.isSocialWelfareQuestion) {
      setAwaitingTransactionName(params.chatId, false);
      const welfareReply = analysis.reply || buildSocialWelfareReply(config);
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, welfareReply);
      return {
        reply: welfareReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
      };
    }

    // Rule 1 Hard Guard: Lookup ONLY if Gemini confirmed explicit transaction inquiry (or awaitingNameNow follow-up)
    if (analysis.wantsRecordLookup) {
      const citizenIds = Array.from(
        new Set(
          [
            ...(analysis.extractedCitizenId ? [analysis.extractedCitizenId] : []),
            ...extractCitizenIdsFromText(rawMessage),
          ].filter(Boolean)
        )
      );
      const extraPhones = Array.from(
        new Set(
          [
            ...(analysis.extractedPhone ? [analysis.extractedPhone] : []),
            ...extractPhonesFromText(rawMessage),
          ].filter(Boolean)
        )
      );

      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: analysis.extractedName || undefined,
        citizenIds,
        extraPhones,
        config,
      });

      if (params.useMemory !== false) {
        saveToMemory(params.chatId, rawMessage, resolved.reply);
      }
      return {
        reply: resolved.reply,
        recordsFound: resolved.recordsFound,
        lookup: resolved.lookup,
        formattedReport: resolved.formattedReport,
        cardId: resolved.cardId,
        cardImageBuffer: resolved.cardImageBuffer,
        responseMode: 'instant_ram',
      };
    }

    // General conversation / office question / unknown topic
    if (awaitingNameNow) {
      setAwaitingTransactionName(params.chatId, false);
    }
    const finalReply = analysis.reply || buildContextualFallbackReply(rawMessage, config);
    if (params.useMemory !== false) {
      saveToMemory(params.chatId, rawMessage, finalReply);
    }
    return {
      reply: finalReply,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'gemini_fast',
    };
  } catch {
    const fallback = buildContextualFallbackReply(rawMessage, config);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, fallback);
    return {
      reply: fallback,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'fallback',
    };
  }
}

/**
 * WhatsApp Voice Note / Audio (PTT) Understanding Entrypoint using Gemini 2.5 Flash:
 * Enforces ALL the exact same privacy, 100% triple-name, social welfare, and office-identity rules!
 */
export async function generateVoiceReceptionistReply(params: {
  chatId: string;
  senderPhone?: string;
  senderPushName?: string;
  audioBase64: string;
  mimeType: string;
  durationSeconds?: number;
  useMemory?: boolean;
}): Promise<ReceptionistResult> {
  cleanupOldConversations();
  const config = getConfig();
  const awaitingNameNow = isAwaitingTransactionName(params.chatId);

  const cleanMimeType =
    (params.mimeType || 'audio/ogg').split(';')[0]?.trim().toLowerCase() || 'audio/ogg';

  if (!isGeminiConfigured()) {
    const fallback = buildVoiceFallbackReply(config);
    if (params.useMemory !== false) saveToMemory(params.chatId, '[رسالة صوتية]', fallback);
    return {
      reply: fallback,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'fallback',
      transcript: '',
    };
  }

  const audioInstruction = [
    `استمع بعناية إلى هذه الرسالة الصوتية (البصمة) المرسلة وحلّل قصد المواطن بدقة:`,
    `1. اكتب نصاً عربياً دقيقاً لما قاله المواطن في حقل transcript. وإذا كان الصوت غير واضح أو مشوّشاً أو صامتاً ولم يُفهم منه شيء، اجعل isUnclearAudio = true.`,
    `2. إذا ذكر المواطن أن طلبه في سوق الشيوخ أو أي مكتب آخر غير مكتب الناصرية، اجعل isOtherOfficeQuestion = true و wantsRecordLookup = false ووجّهه بلطف لمتابعة طلبه مع المكتب الذي قدّم فيه الطلب.`,
    `3. إذا كان يسأل عن الرعاية الاجتماعية أو مستمسكاتها، اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false، واشرح له بالتفصيل هنا أنها غير مربوطة إلكترونياً حالياً مع قائمة المستمسكات المطلوبة حتى لا يتعنى دون فائدة.`,
    `4. إذا طلب المواطن صراحةً البحث أو الاستعلام عن معاملته أو مقابلته في مكتب الناصرية، اجعل wantsRecordLookup = true واستخرج الاسم الثلاثي أو الرباعي الكامل أو رقم ONA أو الهاتف من كلامه فقط.`,
    `5. طبّق قاعدة "لا تقل راجعنا إلا كحل أخير": إذا كانت البصمة استفساراً عاماً أو استشارة إدارية فاشرح له الخطوات والمستمسكات بالتفصيل هنا، وإذا كانت شكوى أو مناشدة فطمئنه واجمع منه (الاسم الكامل، رقم الهاتف، العنوان، ومختصر الموضوع) لرفعها للجنة المختصة، ولا تطلب منه مراجعة المكتب إلا في الحالتين الحصريتين فقط.`,
  ].join('\n');

  try {
    const analysis = await callGeminiWithResilience({
      chatId: params.chatId,
      userParts: [
        {
          inlineData: {
            mimeType: cleanMimeType,
            data: params.audioBase64,
          },
        },
        { text: audioInstruction },
      ],
      config,
      timeoutMs: GEMINI_AUDIO_TIMEOUT_MS,
      awaitingNameNow,
    });

    // Unclear / noisy / silent audio -> politely ask to resend clearly or type text
    if (analysis.isUnclearAudio || (!analysis.transcript && !analysis.reply)) {
      const unclearReply = buildVoiceFallbackReply(config);
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, '[بصمة صوتية غير واضحة]', unclearReply);
      }
      return {
        reply: unclearReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
        transcript: '',
      };
    }

    const transcriptText = analysis.transcript || '[رسالة صوتية]';

    // Other office check (Suq Al-Shuyukh or any office outside Nasiriyah) -> NEVER search Nasiriyah Sheets
    const transcriptOtherOffice = detectOtherOfficeInquiry(analysis.transcript);
    if (analysis.isOtherOfficeQuestion || transcriptOtherOffice.isOtherOffice) {
      setAwaitingTransactionName(params.chatId, false);
      const officeLabel = analysis.otherOfficeName || transcriptOtherOffice.officeLabel;
      const redirectReply = buildOtherOfficeRedirectReply(officeLabel, config);
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, redirectReply);
      }
      return {
        reply: redirectReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
        transcript: analysis.transcript,
      };
    }

    // Social welfare check -> NEVER search Sheets
    const isWelfare = analysis.isSocialWelfareQuestion || isSocialWelfareInquiry(analysis.transcript);
    if (isWelfare) {
      setAwaitingTransactionName(params.chatId, false);
      const welfareReply = analysis.reply || buildSocialWelfareReply(config);
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, welfareReply);
      }
      return {
        reply: welfareReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
        transcript: analysis.transcript,
      };
    }

    // Pure greeting spoken in voice note -> warm Nasiriyah welcome
    if (!analysis.wantsRecordLookup && analysis.transcript && isGreetingOnlyMessage(analysis.transcript)) {
      setAwaitingTransactionName(params.chatId, false);
      const welcome = buildWelcomeReply(config, analysis.transcript);
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, welcome);
      }
      return {
        reply: welcome,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
        transcript: analysis.transcript,
      };
    }

    // Explicit transaction inquiry in voice note -> 100% exact triple-name match + direct PNG card
    const explicitInTranscript = Boolean(
      analysis.transcript && hasExplicitTransactionRequest(analysis.transcript)
    );
    if (analysis.wantsRecordLookup || explicitInTranscript) {
      const citizenIds = Array.from(
        new Set(
          [
            ...(analysis.extractedCitizenId ? [analysis.extractedCitizenId] : []),
            ...extractCitizenIdsFromText(analysis.transcript),
          ].filter(Boolean)
        )
      );
      const extraPhones = Array.from(
        new Set(
          [
            ...(analysis.extractedPhone ? [analysis.extractedPhone] : []),
            ...extractPhonesFromText(analysis.transcript),
          ].filter(Boolean)
        )
      );

      const fallbackCueName = analysis.transcript
        ? extractNameAfterExplicitCue(analysis.transcript)
        : '';

      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: analysis.extractedName || fallbackCueName || undefined,
        citizenIds,
        extraPhones,
        config,
      });

      if (params.useMemory !== false) {
        saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, resolved.reply);
      }
      return {
        reply: resolved.reply,
        recordsFound: resolved.recordsFound,
        lookup: resolved.lookup,
        formattedReport: resolved.formattedReport,
        responseMode: 'instant_ram',
        transcript: analysis.transcript,
        cardId: resolved.cardId,
        cardImageBuffer: resolved.cardImageBuffer,
      };
    }

    const finalReply = analysis.reply || buildVoiceFallbackReply(config);
    if (params.useMemory !== false) {
      saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, finalReply);
    }
    return {
      reply: finalReply,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'gemini_fast',
      transcript: analysis.transcript,
    };
  } catch {
    try {
      const transcribed = await transcribeAudioWithFallbackModel(params.audioBase64, cleanMimeType);
      if (transcribed.length >= 2) {
        const textResult = await generateReceptionistReply({
          chatId: params.chatId,
          senderPhone: params.senderPhone,
          messageText: transcribed,
          useMemory: params.useMemory,
        });
        return {
          ...textResult,
          transcript: transcribed,
        };
      }
    } catch {
      // Fall through to polite Iraqi voice fallback
    }

    const fallback = buildVoiceFallbackReply(config);
    if (params.useMemory !== false) saveToMemory(params.chatId, '[رسالة صوتية]', fallback);
    return {
      reply: fallback,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'fallback',
      transcript: '',
    };
  }
}
