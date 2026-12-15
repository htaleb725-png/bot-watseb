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
  // Set when the citizen confirmed they are asking about an official transaction/request and we asked for their name (or 4th name)
  awaitingTransactionNameUntil?: number;
  // Set when the citizen sent ONLY their name without clarifying whether it is an official request/transaction or welfare/caregiver
  pendingBareName?: string;
  pendingBareNameUntil?: number;
}

interface StructuredGeminiOutput {
  wantsRecordLookup: boolean;
  isBareNameOnly: boolean;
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
const PENDING_BARE_NAME_TTL_MS = 10 * 60 * 1000;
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

function getPendingBareName(chatId: string): string | null {
  const mem = conversationCache.get(chatId);
  if (mem?.pendingBareName && mem.pendingBareNameUntil && mem.pendingBareNameUntil > Date.now()) {
    return mem.pendingBareName;
  }
  return null;
}

function setPendingBareName(chatId: string, name: string | null): void {
  const trimmed = name?.trim() || '';
  const existing = conversationCache.get(chatId);
  if (existing) {
    existing.pendingBareName = trimmed || undefined;
    existing.pendingBareNameUntil = trimmed ? Date.now() + PENDING_BARE_NAME_TTL_MS : undefined;
    existing.updatedAt = Date.now();
  } else if (trimmed) {
    conversationCache.set(chatId, {
      turns: [],
      updatedAt: Date.now(),
      pendingBareName: trimmed,
      pendingBareNameUntil: Date.now() + PENDING_BARE_NAME_TTL_MS,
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
 * or Full-Time Caregiver (المعين المتفرغ / المعاقين / راتب الرعاية).
 * Rule 2: Social welfare and full-time caregiver transactions are NOT in the electronic system
 * -> NEVER search Google Sheets for them; reply immediately directing them to visit the office.
 */
export function isSocialWelfareInquiry(rawText: string): boolean {
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;

  const STRONG_WELFARE_PATTERNS = [
    'الرعايه',
    'رعايه اجتماعيه',
    'رعايه',
    'الحمايه الاجتماعيه',
    'حمايه اجتماعيه',
    'شبكه الحمايه',
    'الباحث الاجتماعي',
    'راتب الرعايه',
    'راتب رعايه',
    'شمول الرعايه',
    'بيان سنوي',
    'المعين المتفرغ',
    'معين متفرغ',
    'المعين',
    'راتب معين',
    'راتب المعين',
    'معاق',
    'المعاق',
    'معاقين',
    'المعاقين',
    'ذوي الاعاقه',
    'اعاقه',
    'الاعاقه',
    'الاحتياجات الخاصه',
  ];

  if (STRONG_WELFARE_PATTERNS.some((pattern) => norm.includes(pattern))) {
    return true;
  }

  // Handle bare/contextual word "معين" while avoiding false matches on a 3+ word personal name like "معين حسن كاظم"
  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.includes('معين')) {
    const hasCaregiverContext =
      tokens.length <= 2 ||
      /\b(متفرغ|راتب|معاق|اعاقه|لجنه|طبيه|استفسار|موضوع|موضوعي|تقديم|شمول|بخصوص|عن|طلب|معامله|معاملتي|طلبي|رعايه|لو)\b/.test(
        norm
      );
    if (hasCaregiverContext) {
      return true;
    }
  }

  return false;
}

/**
 * When the bot just asked "استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟",
 * checks if the citizen chose the second option (welfare / caregiver).
 */
function isWelfareClarificationChoice(rawText: string): boolean {
  if (isSocialWelfareInquiry(rawText)) return true;
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;
  return /\b(الثاني|الثانيه|الاخير|الاخيره|الخيار الثاني)\b/.test(norm);
}

/**
 * When the bot just asked "استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟",
 * checks if the citizen confirmed their inquiry is about an official request/transaction.
 */
function isOfficialRequestConfirmation(rawText: string): boolean {
  if (isSocialWelfareInquiry(rawText)) return false;
  if (hasExplicitTransactionRequest(rawText)) return true;

  const norm = normalizeArabicText(rawText);
  if (!norm) return false;

  const OFFICIAL_CONFIRM_WORDS = [
    'طلب',
    'طلبي',
    'طلبات',
    'طلب رسمي',
    'معامله',
    'معاملتي',
    'معاملات',
    'معامله رسميه',
    'رسمي',
    'رسميه',
    'الاول',
    'الاولى',
    'الخيار الاول',
    'كتاب',
    'نقل',
    'تعيين',
    'تنسيب',
    'خدمات',
    'علاج',
    'صحه',
    'تربيه',
    'كهرباء',
    'بلديه',
    'تقاعد',
    'سلفه',
    'قرض',
    'قطعه',
    'ارض',
    'عقد',
    'اجر',
    'مقابله',
    'صادر',
    'وزاره',
    'مديريه',
    'دائره',
    'اجازه',
    'تعويض',
    'تظلم',
    'موافقه',
    'استثناء',
    'ترقيه',
    'علاوه',
    'فصل سياسي',
    'شهداء',
    'سجناء',
  ];

  return OFFICIAL_CONFIRM_WORDS.some((w) => norm.includes(w));
}

/**
 * Detects whether a message already specifies an official transaction/request topic alongside a name
 * (e.g. "علي حسن كاظم نقل تربية"), meaning the citizen did NOT send a bare unexplained name.
 */
function containsOfficialTransactionTopic(rawText: string): boolean {
  if (hasExplicitTransactionRequest(rawText)) return true;
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;
  return /\b(طلب|طلبي|معامله|معاملتي|كتاب|نقل|تعيين|تنسيب|تقاعد|سلفه|قرض|علاج|وزاره|مديريه|دائره|صادر|مقابله|فصل|تعويض|ترقيه|استثناء|قطعه)\b/.test(
    norm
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

  // Reject if it contains common question, greeting, gratitude, acknowledgment, welfare, or office words
  const norm = normalizeArabicText(cleaned);
  if (
    /\b(وين|متى|شوكت|ليش|شلون|شلونكم|شلونك|شخباركم|بيش|شكد|كم|هل|اريد|ممكن|اكدر|دوام|عنوان|مكان|موقع|رعايه|معين|معاق|اعاقه|مستمسكات|النائب|الحجيه|علا|الناشي|شكرا|مشكور|تسلم|يسلمك|بارك|جزاك|جزاكم|رحم|الله|يحفظك|يحفظكم|يوفقكم|يعافيكم|يعطيكم|قواكم|العافيه|عافيه|عاشت|ايدك|حياك|حياكم|تفضل|هلو|هلا|مرحبا|السلام|عليكم|صباح|مساء|الخير|النور|والديك|والديكم|ممنون|ماقصرت|قصرت|تمام|اوكي|ماشي|حاضر|طيب|زين|نعم|كلا|بس|يعني|اليوم|باجر|الصبح|الظهر|مساعده|محتاج|عندي|سؤال|استفسار|موضوع|شكوى|شكوه|مناشده|مشكله|مكتب|طلب|طلبي|معامله|معاملتي|موجوده|موجود|تفتحون|تعزلون|مفتوح|مغلق|اجيكم|اراجع|مراجعه|عفوا|العفو|اسف|اعتذر|ربي|خير|بخير|شاء)\b/.test(
      norm
    )
  ) {
    return '';
  }

  return sanitizeExtractedName(cleaned);
}

function toAsciiDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

/**
 * Extracts a transaction / outgoing reference number (e.g. "رقم معاملتي 482", "صادر 482", or standalone "482")
 * while strictly ignoring 10-11 digit Iraqi phone numbers.
 */
function extractOutgoingNumberFromText(rawMessage: string): string {
  const ascii = toAsciiDigits(rawMessage).trim();
  if (!ascii) return '';

  // Match explicit cue: "رقم المعاملة 482" / "صادر 482" / "القيد 482" / "رقم طلبي 482"
  const cueMatch = ascii.match(
    /(?:رقم\s*(?:المعامل[ةه]|الطلب|معاملت[يه]|طلب[يه]|الصادر|القيد)|صادر|قيد)\s*[:：#\-]?\s*([0-9]{2,7}(?:\s*\/\s*[\u0600-\u06FFA-Za-z0-9.]+)?)/i
  );
  if (cueMatch?.[1]) {
    const digitsOnly = cueMatch[1].replace(/\D/g, '');
    if (digitsOnly.length >= 2 && digitsOnly.length <= 7) {
      return cueMatch[1].trim();
    }
  }

  // Standalone short number (2-6 digits, not a phone number)
  if (/^[0-9]{2,6}$/.test(ascii)) {
    return ascii;
  }

  return '';
}

/**
 * Keeps replies clean, natural, and typo-free without markdown or AI/bot self-references.
 */
function enforceOfficePersonaSanitizer(text: string, _config: AppConfig): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/كمموظف/g, 'كموظف')
    .replace(/موضف/g, 'موظف')
    .replace(/تضهر/g, 'تظهر')
    .replace(/يضهر/g, 'يظهر')
    .replace(/انشاء\s+الله/g, 'إن شاء الله')
    .replace(/إنشاء\s+الله/g, 'إن شاء الله')
    .replace(/انشالله/g, 'إن شاء الله')
    .trim();
}

// --- Short, Direct, Natural Iraqi Human Clerk Replies ---

function buildWelcomeReply(_config: AppConfig, rawMessage = ''): string {
  const norm = normalizeArabicText(rawMessage);
  if (norm.includes('سلام') || norm.includes('السلام')) {
    return 'وعليكم السلام، أهلاً بك، تفضل شلون نكدر نخدمك؟';
  }
  if (norm.includes('صباح')) {
    return 'صباح النور، أهلاً بك، تفضل شلون نكدر نخدمك؟';
  }
  if (norm.includes('مساء')) {
    return 'مساء النور، أهلاً بك، تفضل شلون نكدر نخدمك؟';
  }
  return 'أهلاً بك، تفضل شلون نكدر نخدمك؟';
}

function buildOtherOfficeRedirectReply(
  officeLabel: string | undefined,
  _config: AppConfig
): string {
  const targetOffice = officeLabel?.trim() || 'المكتب الذي قدّمت فيه طلبك';
  const targetClause =
    targetOffice === 'المكتب الذي قدّمت فيه طلبك'
      ? 'في مكتب آخر خارج الناصرية'
      : `في ${targetOffice}`;

  return `أهلاً بك، المعاملات المقدَّمة ${targetClause} متابعتها تكون لدى ${targetOffice} مباشرةً لأن السجل عندي هنا يخص مكتب الناصرية فقط.`;
}

function buildAskTripleNameReply(_config: AppConfig, _gaveIncompleteName = false): string {
  return 'تأمر أمر، اكتبلي اسمك الثلاثي أو الرباعي (أو رقم المعاملة) حتى أشيكلك إياها فوراً.';
}

function buildBareNameClarificationReply(): string {
  return 'حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟';
}

function buildNotFoundTripleNameReply(queryDesc: string, _config: AppConfig): string {
  const namePart = queryDesc && queryDesc !== 'المذكور' ? ` (${queryDesc})` : '';
  return `حياك الله، بحثت بالاسم${namePart} وما ظهر عندي بالسجل الحالي، تأكدلي من الاسم الرباعي أو نوع المعاملة، وإذا تحب نراجعها بشكل أدق تفضل للمكتب بحي الشموخ من 8 الصبح للـ 12 الظهر.`;
}

function buildPhoneNotFoundReply(phoneDisplay: string, _config: AppConfig): string {
  const formattedPhone = phoneDisplay.startsWith('7') ? `0${phoneDisplay}` : phoneDisplay;
  return `حياك الله، بحثت بالرقم (${formattedPhone}) وما ظهر عندي بالسجل الحالي، تأكدلي من الاسم الرباعي أو نوع المعاملة، وإذا تحب نراجعها بشكل أدق تفضل للمكتب بحي الشموخ من 8 الصبح للـ 12 الظهر.`;
}

function buildSocialWelfareReply(config: AppConfig): string {
  const address = getOfficeAddress(config);
  const hours = getOfficeHours(config);
  return `حياك الله، معاملات الرعاية الاجتماعية والمعين المتفرغ غير مسجلة وغير متوفرة حالياً في النظام الإلكتروني، ياريت تراجع المكتب مباشرة في ${address} (${hours}).`;
}

function buildPoliteOfficeGuidanceReply(_config: AppConfig): string {
  return 'حياك الله، وضحلي سؤالك أو اكتبلي اسمك ونوع استفسارك وبخدمتك.';
}

function buildVoiceFallbackReply(_config: AppConfig): string {
  return 'حياك الله، البصمة ما كانت واضحة زين، ياريت تعيدها بصوت أوضح أو تكتبلي سؤالك وبخدمتك.';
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
    return `حياك الله، ${presenceLine}`;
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
    return `حياك الله، عنوان المكتب: ${getOfficeAddress(config)}، والدوام ${getOfficeHours(config)}.`;
  }

  if (
    norm.includes('مشكور') ||
    norm.includes('شكرا') ||
    norm.includes('رحم الله') ||
    norm.includes('تسلم') ||
    norm.includes('بارك الله')
  ) {
    return 'حياك الله وبارك الله بك، بالخدمة دائماً.';
  }

  return buildPoliteOfficeGuidanceReply(config);
}

/**
 * System Instruction: Real human WhatsApp inquiry clerk (موظف استعلامات) at مكتب النائب علا الناشي في الناصرية.
 * Follows the 4 strict office clerk rules:
 * 1. Short, direct, natural Iraqi WhatsApp replies (no canned long intros, no bullet lists).
 * 2. Social Welfare & Full-Time Caregiver (الرعاية الاجتماعية والمعين المتفرغ) -> immediate office visit guidance.
 * 3. Bare name without clarification -> ask "حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟";
 *    official request/transaction -> immediate sheet lookup.
 * 4. General questions & voice notes -> concise direct clerk reply, zero complaint/new-transaction intake.
 */
function buildSystemInstruction(
  config: AppConfig,
  awaitingNameNow: boolean,
  pendingBareName: string | null
): string {
  const activeDirectives = config.directives
    .filter((d) => d.enabled && d.content.trim().length > 0 && d.id !== 'dir-welfare-default')
    .map((d, idx) => `${idx + 1}. [${d.title}]: ${d.content}`)
    .join('\n');

  const presenceSummary = getPresenceDescription(config.officeInfo.mpPresenceStatus);
  const presenceNote = config.officeInfo.mpPresenceNote.trim();
  const address = getOfficeAddress(config);
  const hours = getOfficeHours(config);

  return [
    `أنت موظف استعلامات في مكتب النائب علا الناشي في الناصرية (${address}، الدوام ${hours}).`,
    ``,
    `طريقة ردك (مهمة جداً — التزم بها حرفياً):`,
    `1. تكلم كموظف حقيقي على واتساب: ردودك قصيرة، مباشرة، محترمة، وباللهجة العراقية الطبيعية (جملة أو جملتين فقط). ممنوع نهائياً إرسال رسائل ترحيبية طويلة أو قوالب محفوظة أو قوائم نقاط (•) في كل رسالة، وممنوع استخدام رموز ماركداون (**)، وممنوع القول إنك بوت أو ذكاء اصطناعي.`,
    `2. قاعدة الرعاية الاجتماعية والمعين المتفرغ (مهمة جداً): إذا سأل المواطن عن (رعاية، رعاية اجتماعية، معين، معين متفرغ، معاق، راتب رعاية)، أو أجاب بعد السؤال أن موضوعه رعاية أو معين: اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false فوراً، وأخبره بوضوح أن معاملات الرعاية الاجتماعية والمعين المتفرغ غير مسجلة أو غير متوفرة حالياً في النظام الإلكتروني، واطلب منه مراجعة المكتب مباشرة (${address}، ${hours}).`,
    `3. الاستعلام عن المعاملات والطلبات المسجلة:`,
    `   - إذا كتب المواطن اسمه فقط بدون توضيح هل موضوعه طلب/معاملة رسمية أم رعاية ومعين${
      awaitingNameNow || pendingBareName ? '' : ' (ولم يسبق أن أوضح أنه يسأل عن طلب/معاملة)'
    }: اجعل isBareNameOnly = true و wantsRecordLookup = false واستخرج الاسم في extractedName، واسأله باختصار: "حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟".`,
    pendingBareName
      ? `   - ملاحظة سياق مهمة: المواطن أرسل اسمه مسبقاً (${pendingBareName}) ونحن سألناه هل استفساره عن طلب/معاملة رسمية أم رعاية ومعين. إذا أجاب بأن موضوعه طلب أو معاملة رسمية فاجعل wantsRecordLookup = true وضع اسمه (${pendingBareName}) في extractedName. وإذا أجاب رعاية أو معين فاجعل isSocialWelfareQuestion = true.`
      : '',
    `   - إذا أوضح المواطن أنه يستعلم عن طلب أو معاملة رسمية أو ذكر رقم المعاملة${
      awaitingNameNow ? ' أو أرسل اسمه استكمالاً للاستعلام' : ''
    }: اجعل wantsRecordLookup = true و isBareNameOnly = false فوراً واستخرج الاسم في extractedName (ممنوع وضع اسم علا الناشي) أو الرقم في extractedCitizenId أو extractedPhone.`,
    `4. إذا ذكر المواطن أن طلبه في سوق الشيوخ أو أي مكتب آخر غير مكتب الناصرية: اجعل isOtherOfficeQuestion = true و wantsRecordLookup = false، وأجبه بجملة قصيرة أن متابعتها تكون لدى ذلك المكتب مباشرةً لأن السجل هنا يخص مكتب الناصرية فقط.`,
    `5. إذا سأل المواطن عن تواجد الست النائب علا الناشي فقط أجب باختصار حسب الحالة المثبتة: ${presenceNote || presenceSummary}`,
    `6. إذا سأل سؤالاً عاماً أو أرسل بصمة صوتية: افهم كلامه وأجبه مباشرة باختصار ووضوح كموظف مكتب، ولا تستلم شكاوى أو معاملات جديدة عبر الواتساب ولا تطلب بيانات لفتح شكوى، ولا تكرر العنوان والدوام إلا عند السؤال عنهما أو للرعاية والمعين أو عند عدم وجود سجل.`,
    `7. التزم بالإملاء العربي الصحيح بدون أخطاء (تظهر، موظف، إن شاء الله)، ولا تخترع أي معلومة أو حالة معاملة غير مؤكدة.`,
    activeDirectives ? `\nتوجيهات إضافية من المكتب:\n${activeDirectives}` : '',
    `8. للبصمات الصوتية: اكتب نص كلام المواطن بدقة في transcript، وإذا كان الصوت غير واضح اجعل isUnclearAudio = true. للنصوص اجعل transcript = "" و isUnclearAudio = false.`,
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
    pendingBareName: existing?.pendingBareName,
    pendingBareNameUntil: existing?.pendingBareNameUntil,
  });
}

function parseStructuredGeminiJson(rawText: string, config: AppConfig): StructuredGeminiOutput {
  const parsed = JSON.parse(rawText.trim()) as Partial<StructuredGeminiOutput>;
  const isSocialWelfareQuestion = parsed.isSocialWelfareQuestion === true;
  const isOtherOfficeQuestion = parsed.isOtherOfficeQuestion === true;
  const isUnclearAudio = parsed.isUnclearAudio === true;
  const isBareNameOnly =
    !isSocialWelfareQuestion &&
    !isOtherOfficeQuestion &&
    !isUnclearAudio &&
    parsed.isBareNameOnly === true;
  const otherOfficeName =
    typeof parsed.otherOfficeName === 'string' ? parsed.otherOfficeName.trim().slice(0, 80) : '';
  const wantsRecordLookup =
    !isSocialWelfareQuestion &&
    !isOtherOfficeQuestion &&
    !isUnclearAudio &&
    !isBareNameOnly &&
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
    isBareNameOnly,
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
        'true عندما يؤكد المواطن أنه يستعلم عن طلب أو معاملة رسمية في مكتب الناصرية أو يذكر رقم معاملته، و false إذا كتب اسمه فقط دون توضيح نوع استفساره أو في التحيات أو الأسئلة العامة أو الرعاية والمعين أو المكاتب الأخرى.',
    },
    isBareNameOnly: {
      type: Type.BOOLEAN,
      description:
        'true فقط عندما يكتب المواطن أو ينطق اسمه فقط بدون أن يوضح هل استفساره عن طلب/معاملة رسمية أم عن رعاية ومعين.',
    },
    isSocialWelfareQuestion: {
      type: Type.BOOLEAN,
      description:
        'true إذا كان السؤال أو الإجابة تتعلق بالرعاية الاجتماعية أو المعين المتفرغ أو المعاقين أو راتب الرعاية.',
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
        'الاسم أو جزء الاسم المستخرج من رسالة المواطن أو من سياق المحادثة للبحث في السجل (ممنوع وضع علا الناشي)، وإلا "".',
    },
    extractedCitizenId: {
      type: Type.STRING,
      description: 'الرقم التعريفي (مثل ONA) أو رقم المعاملة/الصادر إن ذُكر، وإلا "".',
    },
    extractedPhone: {
      type: Type.STRING,
      description: 'رقم الهاتف المذكور نصاً داخل الرسالة إن وجد، وإلا "".',
    },
    transcript: {
      type: Type.STRING,
      description:
        'للرسائل الصوتية فقط: نص ما قاله المواطن باللغة العربية بدقة، وللرسائل النصية "".',
    },
    reply: {
      type: Type.STRING,
      description:
        'رد قصير ومباشر ومحترم باللهجة العراقية الطبيعية كموظف استعلامات حقيقي على واتساب بدون قوالب طويلة أو قوائم نقاط.',
    },
  },
  required: [
    'wantsRecordLookup',
    'isBareNameOnly',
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
  pendingBareName: string | null;
}): Promise<StructuredGeminiOutput> {
  const ai = getGeminiClient();
  const systemInstruction = buildSystemInstruction(
    params.config,
    params.awaitingNameNow,
    params.pendingBareName
  );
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
  pendingBareName: string | null;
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
        pendingBareName: params.pendingBareName,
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
 * Executes an immediate Google Sheets RAM lookup for full names, partial names,
 * ONA IDs, transaction/outgoing numbers, or explicit phones, returning concise
 * 1-2 sentence Iraqi clerk replies (plus PNG digital card when a single citizen matches).
 */
async function executeVerifiedTransactionLookup(params: {
  chatId: string;
  nameQuery?: string;
  citizenIds?: string[];
  outgoingNumberQuery?: string;
  extraPhones?: string[];
  config: AppConfig;
  precomputedLookup?: CitizenLookupBundle;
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
  const outgoingNumberQuery = params.outgoingNumberQuery?.trim() || '';
  const rawName = params.nameQuery?.trim() || '';
  const nameTokens = rawName ? splitCanonicalNameTokens(rawName) : [];
  const hasUsableName =
    nameTokens.length >= 2 || (nameTokens.length === 1 && nameTokens[0]!.length >= 3);

  if (citizenIds.length === 0 && extraPhones.length === 0 && !outgoingNumberQuery && !hasUsableName) {
    setAwaitingTransactionName(chatId, true);
    return {
      reply: buildAskTripleNameReply(config, nameTokens.length > 0),
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
    };
  }

  const lookup =
    params.precomputedLookup ??
    (await lookupCitizenInGoogleSheets({
      citizenIds,
      outgoingNumberQuery: outgoingNumberQuery || undefined,
      extraPhones,
      nameQuery: hasUsableName ? rawName : undefined,
    }));

  const formattedReport = formatAllowedCitizenReport(lookup);

  // Multiple similar names -> list them concisely and ask to confirm 4th name or request type
  if (lookup.ambiguousMatch && formattedReport) {
    setAwaitingTransactionName(chatId, true);
    return {
      reply: formattedReport,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // Verified single match -> concise 1-2 sentence Iraqi reply + PNG Digital Card
  if (lookup.totalRequests > 0 && formattedReport) {
    setAwaitingTransactionName(chatId, false);
    const card = createDigitalInquiryCard(lookup, config);
    const tpl = config.cardSettings.whatsappTemplate || '';
    const isOldVerboseDefault =
      tpl.includes('تم التحقق من طلبك المسجّل لدينا') || tpl.includes('{details}');
    const replyCaption = isOldVerboseDefault
      ? formattedReport
      : renderWhatsAppCardReply(lookup, card, config) || formattedReport;

    let cardImageBuffer: Buffer | undefined;
    try {
      cardImageBuffer = renderDigitalCardPngBuffer(card);
    } catch {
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
      reply: `${formattedReport} إذا تحب نراجعها بشكل أدق تفضل للمكتب بحي الشموخ من 8 الصبح للـ 12 الظهر.`,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // Not found -> concise polite Iraqi reply with حي الشموخ 8-12 closing; keep awaitingName active so 4th-name correction searches immediately
  setAwaitingTransactionName(chatId, true);
  setPendingBareName(chatId, null);

  if (extraPhones.length > 0 && !hasUsableName && citizenIds.length === 0 && !outgoingNumberQuery) {
    return {
      reply: buildPhoneNotFoundReply(extraPhones[0]!, config),
      recordsFound: 0,
      lookup,
      formattedReport: '',
    };
  }

  const queryDesc =
    citizenIds[0] || outgoingNumberQuery || (hasUsableName ? rawName : '') || extraPhones[0] || 'المذكور';
  return {
    reply: buildNotFoundTripleNameReply(queryDesc, config),
    recordsFound: 0,
    lookup,
    formattedReport: '',
  };
}

/**
 * Text Message Entrypoint:
 * - Rule 1: Short, direct, respectful natural Iraqi WhatsApp clerk replies.
 * - Rule 2: Immediate Social Welfare & Full-Time Caregiver response (office visit guidance).
 * - Rule 3: Bare name without clarification -> ask "حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟";
 *           upon confirming official request/transaction (or explicit request/number), search Sheets immediately.
 * - Rule 4: General questions answered concisely; zero complaint or new-transaction intake via WhatsApp.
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
  const pendingBareName = getPendingBareName(params.chatId);

  // GUARD 1: Pure greeting -> short natural Iraqi welcome
  if (isGreetingOnlyMessage(rawMessage)) {
    setAwaitingTransactionName(params.chatId, false);
    setPendingBareName(params.chatId, null);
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

  // GUARD 2A: Suq Al-Shuyukh / Other Offices -> NEVER search Nasiriyah Sheets
  const otherOfficeCheck = detectOtherOfficeInquiry(rawMessage);
  if (otherOfficeCheck.isOtherOffice) {
    setAwaitingTransactionName(params.chatId, false);
    setPendingBareName(params.chatId, null);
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

  // GUARD 2B (Rule 2): Social Welfare & Full-Time Caregiver -> immediate clear office-visit reply (0ms)
  const welfareQuestion =
    isSocialWelfareInquiry(rawMessage) ||
    (Boolean(pendingBareName) && isWelfareClarificationChoice(rawMessage));
  if (welfareQuestion) {
    setAwaitingTransactionName(params.chatId, false);
    setPendingBareName(params.chatId, null);
    const welfareReply = buildSocialWelfareReply(config);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, welfareReply);
    return {
      reply: welfareReply,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'instant_ram',
    };
  }

  const explicitTxRequest = hasExplicitTransactionRequest(rawMessage);
  const hasOfficialTopic = containsOfficialTransactionTopic(rawMessage);
  const regexIds = extractCitizenIdsFromText(rawMessage);
  const regexPhones = extractPhonesFromText(rawMessage);
  const outgoingNum = extractOutgoingNumberFromText(rawMessage);
  const cueName = extractNameAfterExplicitCue(rawMessage);
  const pureNameCandidate = isPureNameReplyCandidate(rawMessage);

  // GUARD 2C (Rule 3 follow-up): Citizen previously sent their bare name and now confirms it's an official request/transaction!
  if (pendingBareName && (isOfficialRequestConfirmation(rawMessage) || regexIds.length > 0 || Boolean(outgoingNum))) {
    setPendingBareName(params.chatId, null);
    const updatedName = cueName || pureNameCandidate;
    const effectiveName =
      updatedName && splitCanonicalNameTokens(updatedName).length >= splitCanonicalNameTokens(pendingBareName).length
        ? updatedName
        : pendingBareName;

    const resolved = await executeVerifiedTransactionLookup({
      chatId: params.chatId,
      nameQuery: effectiveName,
      citizenIds: regexIds,
      outgoingNumberQuery: outgoingNum || undefined,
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

  // GUARD 3A: Direct explicit official transaction lookup (explicit inquiry, awaiting name follow-up, topic+name, ONA ID, or outgoing number)
  if (
    explicitTxRequest ||
    awaitingNameNow ||
    (hasOfficialTopic && Boolean(cueName || pureNameCandidate)) ||
    regexIds.length > 0 ||
    Boolean(outgoingNum)
  ) {
    const candidateName =
      cueName ||
      (awaitingNameNow || hasOfficialTopic ? pureNameCandidate || sanitizeExtractedName(rawMessage) : '');

    if (candidateName || regexIds.length > 0 || regexPhones.length > 0 || outgoingNum) {
      setPendingBareName(params.chatId, null);
      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: candidateName || undefined,
        citizenIds: regexIds,
        outgoingNumberQuery: outgoingNum || undefined,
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

    if (explicitTxRequest) {
      setAwaitingTransactionName(params.chatId, true);
      setPendingBareName(params.chatId, null);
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

  // GUARD 3B (Rule 3 bare-name clarification):
  // Citizen wrote ONLY their name without clarifying whether it's an official request/transaction or welfare/caregiver
  // -> Save pendingBareName and ask concisely: "حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟"
  const bareNameCandidate = !hasOfficialTopic ? cueName || pureNameCandidate : '';
  if (bareNameCandidate) {
    const bareTokens = splitCanonicalNameTokens(bareNameCandidate);
    if (bareTokens.length >= 2) {
      setPendingBareName(params.chatId, bareNameCandidate);
      setAwaitingTransactionName(params.chatId, false);
      const clarifyReply = buildBareNameClarificationReply();
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, clarifyReply);
      return {
        reply: clarifyReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'instant_ram',
      };
    }

    // Single-word candidate (>= 3 chars): only treat as bare name if it actually matches a registered name in RAM Sheets
    if (bareTokens.length === 1 && bareTokens[0]!.length >= 3) {
      const probeLookup = await lookupCitizenInGoogleSheets({
        nameQuery: bareNameCandidate,
      });
      const hasSheetHit =
        probeLookup.totalRequests > 0 ||
        probeLookup.registeredInInquiriesOnly ||
        Boolean(probeLookup.ambiguousMatch);
      if (hasSheetHit) {
        setPendingBareName(params.chatId, bareNameCandidate);
        setAwaitingTransactionName(params.chatId, false);
        const clarifyReply = buildBareNameClarificationReply();
        if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, clarifyReply);
        return {
          reply: clarifyReply,
          recordsFound: 0,
          lookup: buildEmptyLookup(),
          formattedReport: '',
          responseMode: 'instant_ram',
        };
      }
    }
  }

  // CONTEXTUAL BRAIN: Gemini 2.5 Flash (Zero Thinking Latency)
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
      pendingBareName,
    });

    if (analysis.isOtherOfficeQuestion) {
      setAwaitingTransactionName(params.chatId, false);
      setPendingBareName(params.chatId, null);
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

    if (analysis.isSocialWelfareQuestion) {
      setAwaitingTransactionName(params.chatId, false);
      setPendingBareName(params.chatId, null);
      const welfareReply = buildSocialWelfareReply(config);
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, welfareReply);
      return {
        reply: welfareReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
      };
    }

    if (analysis.isBareNameOnly && analysis.extractedName && !awaitingNameNow) {
      setPendingBareName(params.chatId, analysis.extractedName);
      setAwaitingTransactionName(params.chatId, false);
      const clarifyReply = buildBareNameClarificationReply();
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, clarifyReply);
      return {
        reply: clarifyReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
      };
    }

    if (analysis.wantsRecordLookup) {
      setPendingBareName(params.chatId, null);
      const citizenIds = Array.from(
        new Set(
          [
            ...(analysis.extractedCitizenId && /^ONA/i.test(analysis.extractedCitizenId)
              ? [analysis.extractedCitizenId]
              : []),
            ...regexIds,
          ].filter(Boolean)
        )
      );
      const geminiOutgoing =
        analysis.extractedCitizenId && !/^ONA/i.test(analysis.extractedCitizenId)
          ? analysis.extractedCitizenId
          : outgoingNum;
      const extraPhones = Array.from(
        new Set(
          [
            ...(analysis.extractedPhone ? [analysis.extractedPhone] : []),
            ...regexPhones,
          ].filter(Boolean)
        )
      );

      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: analysis.extractedName || pendingBareName || undefined,
        citizenIds,
        outgoingNumberQuery: geminiOutgoing || undefined,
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

    if (awaitingNameNow) {
      setAwaitingTransactionName(params.chatId, false);
    }
    if (pendingBareName) {
      setPendingBareName(params.chatId, null);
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
 * Understands spoken Iraqi Arabic, enforces the same 4 clerk rules (welfare/caregiver immediate guidance,
 * bare-name clarification, instant sheet lookup on confirmed official requests, concise general answers).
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
  const pendingBareName = getPendingBareName(params.chatId);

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
    `استمع لهذه البصمة الصوتية ورد كموظف استعلامات حقيقي على واتساب (ردود قصيرة، مباشرة، محترمة، باللهجة العراقية الطبيعية، بدون قوالب طويلة أو قوائم نقاط):`,
    `1. اكتب كلام المواطن بدقة في transcript؛ وإذا كان الصوت غير واضح اجعل isUnclearAudio = true.`,
    `2. إذا ذكر أن طلبه في سوق الشيوخ أو أي مكتب آخر، اجعل isOtherOfficeQuestion = true و wantsRecordLookup = false.`,
    `3. إذا سأل عن الرعاية الاجتماعية أو المعين المتفرغ أو المعاق أو راتب الرعاية، اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false.`,
    `4. إذا ذكر اسمه فقط دون أن يوضح هل موضوعه طلب/معاملة رسمية أم رعاية ومعين، اجعل isBareNameOnly = true و wantsRecordLookup = false واستخرج الاسم في extractedName.`,
    `5. إذا سأل عن طلب أو معاملة رسمية أو رقم معاملة${
      pendingBareName ? ` (أو أكد أن استفساره عن طلب رسمي للاسم ${pendingBareName})` : ''
    }، اجعل wantsRecordLookup = true واستخرج الاسم في extractedName أو الرقم في extractedCitizenId.`,
    `6. إذا سأل سؤالاً عاماً أجبه مباشرة باختصار ووضوح، ولا تستلم شكاوى أو معاملات جديدة عبر الواتساب.`,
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
      pendingBareName,
    });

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

    const transcriptOtherOffice = detectOtherOfficeInquiry(analysis.transcript);
    if (analysis.isOtherOfficeQuestion || transcriptOtherOffice.isOtherOffice) {
      setAwaitingTransactionName(params.chatId, false);
      setPendingBareName(params.chatId, null);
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

    const isWelfare =
      analysis.isSocialWelfareQuestion ||
      isSocialWelfareInquiry(analysis.transcript) ||
      (Boolean(pendingBareName) && isWelfareClarificationChoice(analysis.transcript));
    if (isWelfare) {
      setAwaitingTransactionName(params.chatId, false);
      setPendingBareName(params.chatId, null);
      const welfareReply = buildSocialWelfareReply(config);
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

    if (!analysis.wantsRecordLookup && !analysis.isBareNameOnly && analysis.transcript && isGreetingOnlyMessage(analysis.transcript)) {
      setAwaitingTransactionName(params.chatId, false);
      setPendingBareName(params.chatId, null);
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

    const explicitInTranscript = Boolean(
      analysis.transcript &&
        (hasExplicitTransactionRequest(analysis.transcript) ||
          containsOfficialTransactionTopic(analysis.transcript))
    );
    const confirmedPendingOfficial = Boolean(
      pendingBareName &&
        (isOfficialRequestConfirmation(analysis.transcript) || analysis.wantsRecordLookup)
    );
    const transcriptOutgoing = analysis.transcript
      ? extractOutgoingNumberFromText(analysis.transcript)
      : '';
    const fallbackCueName = analysis.transcript
      ? extractNameAfterExplicitCue(analysis.transcript) || isPureNameReplyCandidate(analysis.transcript)
      : '';

    // Bare spoken name without clarification -> ask "طلب/معاملة رسمية لو رعاية ومعين؟"
    if (
      !awaitingNameNow &&
      !confirmedPendingOfficial &&
      !explicitInTranscript &&
      !transcriptOutgoing &&
      (analysis.isBareNameOnly ||
        (!analysis.wantsRecordLookup && Boolean(fallbackCueName) && splitCanonicalNameTokens(fallbackCueName).length >= 2))
    ) {
      const bareName = analysis.extractedName || fallbackCueName;
      if (bareName) {
        setPendingBareName(params.chatId, bareName);
        setAwaitingTransactionName(params.chatId, false);
        const clarifyReply = buildBareNameClarificationReply();
        if (params.useMemory !== false) {
          saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, clarifyReply);
        }
        return {
          reply: clarifyReply,
          recordsFound: 0,
          lookup: buildEmptyLookup(),
          formattedReport: '',
          responseMode: 'gemini_fast',
          transcript: analysis.transcript,
        };
      }
    }

    if (
      analysis.wantsRecordLookup ||
      explicitInTranscript ||
      confirmedPendingOfficial ||
      Boolean(transcriptOutgoing) ||
      (awaitingNameNow && Boolean(analysis.extractedName || fallbackCueName))
    ) {
      setPendingBareName(params.chatId, null);
      const citizenIds = Array.from(
        new Set(
          [
            ...(analysis.extractedCitizenId && /^ONA/i.test(analysis.extractedCitizenId)
              ? [analysis.extractedCitizenId]
              : []),
            ...extractCitizenIdsFromText(analysis.transcript),
          ].filter(Boolean)
        )
      );
      const outgoingNum =
        (analysis.extractedCitizenId && !/^ONA/i.test(analysis.extractedCitizenId)
          ? analysis.extractedCitizenId
          : '') || transcriptOutgoing;
      const extraPhones = Array.from(
        new Set(
          [
            ...(analysis.extractedPhone ? [analysis.extractedPhone] : []),
            ...extractPhonesFromText(analysis.transcript),
          ].filter(Boolean)
        )
      );

      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: analysis.extractedName || fallbackCueName || pendingBareName || undefined,
        citizenIds,
        outgoingNumberQuery: outgoingNum || undefined,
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
