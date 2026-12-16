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
  // Set when a lookup hit multiple similar names (strict privacy: no names disclosed) and we asked for 4th name + type + ministry/phone
  pendingDisambiguationName?: string;
  pendingDisambiguationUntil?: number;
  // Tracks consecutive not-found attempts so 1st attempt asks to verify name/type and 2nd attempt guides to office visit
  notFoundCount?: number;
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
  extractedRequestType: string;
  extractedMinistry: string;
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
const AWAITING_NAME_TTL_MS = 8 * 60 * 1000;
const PENDING_BARE_NAME_TTL_MS = 10 * 60 * 1000;
const PENDING_DISAMBIGUATION_TTL_MS = 10 * 60 * 1000;
const MAX_TURNS = 12;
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

function getPendingDisambiguationName(chatId: string): string | null {
  const mem = conversationCache.get(chatId);
  if (
    mem?.pendingDisambiguationName &&
    mem.pendingDisambiguationUntil &&
    mem.pendingDisambiguationUntil > Date.now()
  ) {
    return mem.pendingDisambiguationName;
  }
  return null;
}

function setPendingDisambiguationName(chatId: string, name: string | null): void {
  const trimmed = name?.trim() || '';
  const existing = conversationCache.get(chatId);
  if (existing) {
    existing.pendingDisambiguationName = trimmed || undefined;
    existing.pendingDisambiguationUntil = trimmed
      ? Date.now() + PENDING_DISAMBIGUATION_TTL_MS
      : undefined;
    existing.updatedAt = Date.now();
  } else if (trimmed) {
    conversationCache.set(chatId, {
      turns: [],
      updatedAt: Date.now(),
      pendingDisambiguationName: trimmed,
      pendingDisambiguationUntil: Date.now() + PENDING_DISAMBIGUATION_TTL_MS,
    });
  }
}

function getNotFoundCount(chatId: string): number {
  return conversationCache.get(chatId)?.notFoundCount ?? 0;
}

function setNotFoundCount(chatId: string, count: number): void {
  const existing = conversationCache.get(chatId);
  if (existing) {
    existing.notFoundCount = count;
    existing.updatedAt = Date.now();
  } else if (count > 0) {
    conversationCache.set(chatId, {
      turns: [],
      updatedAt: Date.now(),
      notFoundCount: count,
    });
  }
}

function clearLookupFlowState(chatId: string): void {
  setAwaitingTransactionName(chatId, false);
  setPendingBareName(chatId, null);
  setPendingDisambiguationName(chatId, null);
  setNotFoundCount(chatId, 0);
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

/**
 * Golden Rule helper: detects pure gratitude, prayers, or warm Iraqi compliments
 * ("جزاك الله خير", "مشكور", "حبيبي الغالي", "رحم الله والديك", "يعطيك العافية")
 * so they NEVER trigger a sheet search or bare-name prompt.
 */
function isGratitudeOrComplimentOnly(rawText: string): boolean {
  if (/\d/.test(rawText) || rawText.includes('؟') || rawText.includes('?')) {
    return false;
  }
  if (
    hasExplicitTransactionRequest(rawText) ||
    isSocialWelfareInquiry(rawText) ||
    extractNameAfterExplicitCue(rawText)
  ) {
    return false;
  }

  const norm = normalizeArabicText(rawText);
  if (!norm) return false;
  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return false;

  const GRATITUDE_WORDS = new Set([
    'شكرا',
    'جزيلا',
    'مشكور',
    'مشكورين',
    'تسلم',
    'يسلمك',
    'يسلمكم',
    'تسلمون',
    'بارك',
    'الله',
    'بك',
    'بيك',
    'بيكم',
    'فيك',
    'فيكم',
    'جزاك',
    'جزاكم',
    'خير',
    'خيرا',
    'الخير',
    'رحم',
    'يرحم',
    'والديك',
    'والديكم',
    'يعطيك',
    'يعطيكم',
    'العافيه',
    'عافيه',
    'قواك',
    'قواكم',
    'يحفظك',
    'يحفظكم',
    'يوفقك',
    'يوفقكم',
    'عاشت',
    'ايدك',
    'ايدكم',
    'يدك',
    'ممنون',
    'ممنونك',
    'ممنونين',
    'ما',
    'قصرت',
    'قصرتوا',
    'ماقصرت',
    'حبيبي',
    'حبيب',
    'قلبي',
    'كلبي',
    'الغالي',
    'الغالين',
    'غالي',
    'ورده',
    'الورد',
    'تاج',
    'راسي',
    'فدوه',
    'لكلبك',
    'لقلبك',
    'عيني',
    'عمري',
    'اخي',
    'اخوي',
    'خويه',
    'استاذ',
    'استاذنا',
    'شيخنا',
    'الطيب',
    'الطيبين',
    'حياك',
    'حياكم',
    'يا',
    'ربي',
    'كلك',
    'ذوق',
    'تمام',
    'اوكي',
    'ماشي',
    'عفوا',
    'العفو',
  ]);

  let matched = 0;
  for (const t of tokens) {
    if (GRATITUDE_WORDS.has(t)) matched += 1;
  }
  return matched === tokens.length;
}

/**
 * Golden Rule helper: detects general/procedural questions, explanations, or conversational references
 * ("أريد أستفسر", "هذا", "نفسه", "أي هم", "عندي بديل", "وين أقدم", "شلون أرفع معاملة نقل", "شنو اسمك")
 * so they go to the smart AI consultant instead of falsely searching the sheet for non-name words.
 */
function isProceduralOrGeneralNonNameMessage(rawText: string): boolean {
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;

  // Short contextual references ("هذا", "نفسه", "أي هم", "نعم", "لا")
  if (
    /^(هذا|هذه|نفسه|نفسها|اي هم|هم|اي|نعم|لا|كلا|تمام|اوكي|ماشي|شنو|ها|شلون|وين)$/.test(norm)
  ) {
    return true;
  }

  // Questions about bot/clerk identity or general office/procedural advice
  if (
    /\b(شنو اسمك|شسمك|منو انت|منو وياي|عندي بديل|بديل|وين اقدم|شلون اقدم|شلون ارفع|كيف اقدم|كيفيه|كيف|شلون انقل|نقل بين المحافظات|وين دائره|اين دائره|مستمسكات|شروط|اجراءات|اريد اقدم|اريد استفسر|عندي سؤال|عندي استفسار|ممكن استفسار|ممكن سؤال)\b/.test(
      norm
    )
  ) {
    return true;
  }

  // Question marks without an explicit "اسمي ..." or citizen ID usually signal a general question
  if (
    (rawText.includes('؟') || rawText.includes('?')) &&
    !hasExplicitTransactionRequest(rawText) &&
    !extractNameAfterExplicitCue(rawText)
  ) {
    return true;
  }

  return false;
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

  // Golden Rule: reject any question, greeting, gratitude, compliment, reference, procedural, welfare, or office word
  const norm = normalizeArabicText(cleaned);
  if (
    /\b(وين|اين|متى|شوكت|ليش|شلون|شلونكم|شلونك|شخباركم|شنو|شسمك|اسمك|منو|انت|بيش|شكد|كم|هل|كيف|كيفيه|اريد|ممكن|اكدر|اقدر|دوام|عنوان|مكان|موقع|رعايه|معين|معاق|اعاقه|مستمسكات|شروط|اجراءات|النائب|الحجيه|علا|الناشي|شكرا|مشكور|مشكورين|تسلم|يسلمك|يسلمكم|بارك|جزاك|جزاكم|رحم|يرحم|الله|يحفظك|يحفظكم|يوفقك|يوفقكم|يعافيكم|يعطيك|يعطيكم|قواك|قواكم|العافيه|عافيه|عاشت|ايدك|ايدكم|حياك|حياكم|تفضل|هلو|هلا|مرحبا|السلام|عليكم|صباح|مساء|الخير|النور|والديك|والديكم|ممنون|ممنونك|ماقصرت|قصرت|حبيبي|حبيب|الغالي|الغالين|غالي|ورده|الورد|تاج|راسي|فدوه|قلبي|كلبي|عمري|عيني|تمام|اوكي|ماشي|حاضر|طيب|زين|نعم|كلا|بس|يعني|اليوم|باجر|الصبح|الظهر|مساعده|محتاج|عندي|عندكم|عدكم|سؤال|استفسار|استفسر|توضيح|موضوع|شكوى|شكوه|مناشده|مشكله|مكتب|طلب|طلبي|معامله|معاملتي|بديل|اقدم|ارفع|رفع|تقديم|نقل|تعيين|تنسيب|كتاب|دائره|وزاره|مديريه|محافظه|محافظات|بين|هذا|هذه|نفسه|نفسها|هم|اي|موجوده|موجود|تفتحون|تعزلون|مفتوح|مغلق|اجيكم|اراجع|مراجعه|عفوا|العفو|اسف|اعتذر|ربي|خير|بخير|شاء|اخي|اخوي|خويه|اختي|استاذ|استاذنا|شيخنا|حجي)\b/.test(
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

// --- Varied, Natural Iraqi Human Consultant & First Inquiry Clerk Replies ---

function pickNaturalVariant(chatId: string, variants: string[]): string {
  const turnCount = conversationCache.get(chatId)?.turns.length ?? 0;
  let hash = turnCount;
  for (let i = 0; i < chatId.length; i += 1) {
    hash = (hash * 31 + chatId.charCodeAt(i)) >>> 0;
  }
  return variants[hash % variants.length]!;
}

function buildWelcomeReply(_config: AppConfig, rawMessage = '', chatId = ''): string {
  const norm = normalizeArabicText(rawMessage);
  if (norm.includes('سلام') || norm.includes('السلام')) {
    return pickNaturalVariant(chatId || rawMessage, [
      'وعليكم السلام ورحمة الله، حياك الله أخي، تفضل بشنو نكدر نخدمك؟',
      'وعليكم السلام وأهلاً وسهلاً بك، تفضل شلون نكدر نساعدك اليوم؟',
      'وعليكم السلام، يا هلا بك بمكتب النائب علا الناشي في الناصرية، تفضل أمرني؟',
    ]);
  }
  if (norm.includes('صباح')) {
    return pickNaturalVariant(chatId || rawMessage, [
      'صباح النور والسرور، حياك الله، تفضل بشنو نكدر نخدمك؟',
      'صباح الخيرات، أهلاً بك، تفضل شلون نكدر نساعدك؟',
    ]);
  }
  if (norm.includes('مساء')) {
    return pickNaturalVariant(chatId || rawMessage, [
      'مساء النور والورد، حياك الله، تفضل بشنو نكدر نخدمك؟',
      'مساء الخيرات، أهلاً بك، تفضل أمرني؟',
    ]);
  }
  return pickNaturalVariant(chatId || rawMessage, [
    'أهلاً وسهلاً بك، حياك الله، تفضل شلون نكدر نخدمك؟',
    'يا هلا بك، تفضل بشنو نكدر نساعدك اليوم؟',
  ]);
}

function buildGratitudeReply(rawMessage = '', chatId = ''): string {
  const norm = normalizeArabicText(rawMessage);
  if (norm.includes('والديك')) {
    return pickNaturalVariant(chatId || rawMessage, [
      'يرحم والديك وبارك الله بك، بالخدمة بأي وقت أخي.',
      'والديك بالجنة يا رب، حاضرين وبخدمتك دائماً.',
    ]);
  }
  if (norm.includes('يعطيك') || norm.includes('عافيه') || norm.includes('العافيه')) {
    return pickNaturalVariant(chatId || rawMessage, [
      'الله يعافيك ويحفظك أخي، بالخدمة دائماً.',
      'الله يعافي قلبك، حاضرين بأي وقت تحتاجنا بيه.',
    ]);
  }
  if (norm.includes('حبيبي') || norm.includes('الغالي') || norm.includes('غالي')) {
    return pickNaturalVariant(chatId || rawMessage, [
      'حبيبي الله يحفظك ويبارك بك، تفضل إذا عندك أي استفسار حاضرين.',
      'على راسي الله يسلمك، بالخدمة بأي وقت أخي.',
    ]);
  }
  return pickNaturalVariant(chatId || rawMessage, [
    'وإياكم يا رب، بارك الله بك وبالخدمة دائماً.',
    'العفو أخي، واجبنا وحاضرين بأي وقت تحتاجنا بيه.',
    'الله يحفظك ويسلمك، أهلاً بك دائماً.',
  ]);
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

  return `أهلاً بك، المعاملات المقدَّمة ${targetClause} متابعتها تكون لدى ${targetOffice} مباشرةً لأن السجل هنا يخص مكتب الناصرية فقط.`;
}

function buildAskTripleNameReply(_config: AppConfig, _gaveIncompleteName = false, chatId = ''): string {
  return pickNaturalVariant(chatId, [
    'تأمر أمر، اكتبلي اسمك الثلاثي أو الرباعي (أو رقم المعاملة) حتى أشيكلك إياها فوراً.',
    'حاضر أخي، زودني باسمك الكامل أو رقم المعاملة حتى أبحثلك عنها بالسجل.',
  ]);
}

function buildBareNameClarificationReply(): string {
  return 'حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟';
}

function buildNotFoundTripleNameReply(
  queryDesc: string,
  config: AppConfig,
  attemptNumber = 1,
  chatId = ''
): string {
  const namePart = queryDesc && queryDesc !== 'المذكور' ? ` (${queryDesc})` : '';
  const address = getOfficeAddress(config);
  const hours = getOfficeHours(config);

  // First attempt: gently ask citizen to double-check full 4-part name or transaction type before suggesting an office visit
  if (attemptNumber <= 1) {
    return pickNaturalVariant(chatId || queryDesc, [
      `حياك الله، شيكت السجل بالاسم${namePart} وما ظهر عندي حالياً. ياريت تتأكدلي من كتابة الاسم الرباعي الكامل بشكل دقيق أو تذكرلي نوع المعاملة حتى أعيد البحث لك.`,
      `أهلاً بك، للأسف ما لقيت سجل مطابق للاسم${namePart} حالياً. إذا ممكن تزودني بالاسم الرباعي الصحيح أو نوع المعاملة والجهة حتى أتأكدلك مرة ثانية.`,
    ]);
  }

  // Subsequent attempt after confirming name -> politely direct to in-person office visit
  return pickNaturalVariant(`${chatId}-${attemptNumber}`, [
    `حياك الله، تأكدت مرة ثانية بالاسم${namePart} وما ظهر عندي بالنظام الإلكتروني حالياً. الأفضل تراجعنا للمكتب مباشرة في ${address} (${hours}) حتى نراجعها لك بشكل أدق من السجلات الورقية.`,
    `عذراً أخي، بعد إعادة التدقيق بالاسم${namePart} ما ظهر قيد إلكتروني مطابق حالياً؛ ياريت تتفضل لمقر المكتب في ${address} (${hours}) لمتابعة معاملتك بشكل مباشر.`,
  ]);
}

function buildPhoneNotFoundReply(
  phoneDisplay: string,
  config: AppConfig,
  attemptNumber = 1
): string {
  const formattedPhone = phoneDisplay.startsWith('7') ? `0${phoneDisplay}` : phoneDisplay;
  if (attemptNumber <= 1) {
    return `حياك الله، بحثت بالرقم (${formattedPhone}) وما ظهر عندي قيد مطابق حالياً؛ ياريت تكتبلي الاسم الرباعي الكامل أو نوع المعاملة حتى أتحققلك بالاسم.`;
  }
  return `حياك الله، ما ظهر قيد مرتبط بالرقم (${formattedPhone}) حالياً؛ إذا تحب نراجعها بشكل أدق تفضل لمقر المكتب في ${getOfficeAddress(config)} (${getOfficeHours(config)}).`;
}

function buildSocialWelfareReply(config: AppConfig, chatId = ''): string {
  const address = getOfficeAddress(config);
  const hours = getOfficeHours(config);
  return pickNaturalVariant(chatId, [
    `حياك الله، معاملات الرعاية الاجتماعية والمعين المتفرغ غير مسجلة وغير متوفرة حالياً في النظام الإلكتروني، وتحتاج مراجعة المكتب مباشرة في ${address} (${hours}).`,
    `أهلاً بك أخي، بخصوص الرعاية الاجتماعية والمعين المتفرغ، هذه المعاملات غير متوفرة حالياً على النظام الإلكتروني؛ ياريت تراجع المكتب مباشرة في ${address} (${hours}).`,
  ]);
}

function buildPoliteOfficeGuidanceReply(_config: AppConfig, chatId = ''): string {
  return pickNaturalVariant(chatId, [
    'حياك الله، ممكن توضحلي سؤالك أكثر حتى أساعدك بأفضل شكل؟',
    'أهلاً بك أخي، وضحلي بشنو تحب أساعدك بالضبط وبخدمتك.',
  ]);
}

function buildVoiceFallbackReply(_config: AppConfig): string {
  return 'حياك الله، البصمة ما كانت واضحة زين، ياريت تعيدها بصوت أوضح أو تكتبلي استفسارك وبخدمتك.';
}

function buildContextualFallbackReply(
  messageText: string,
  config: AppConfig,
  chatId = ''
): string {
  const otherOffice = detectOtherOfficeInquiry(messageText);
  if (otherOffice.isOtherOffice) {
    return buildOtherOfficeRedirectReply(otherOffice.officeLabel, config);
  }

  if (isSocialWelfareInquiry(messageText)) {
    return buildSocialWelfareReply(config, chatId);
  }

  if (isGreetingOnlyMessage(messageText)) {
    return buildWelcomeReply(config, messageText, chatId);
  }

  if (isGratitudeOrComplimentOnly(messageText)) {
    return buildGratitudeReply(messageText, chatId);
  }

  const norm = normalizeArabicText(messageText);

  if (/\b(شنو اسمك|شسمك|منو انت|منو وياي)\b/.test(norm)) {
    return 'أهلاً بك، وياك مكتب النائب علا الناشي في الناصرية، تفضل بشنو نكدر نخدمك؟';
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
    return `حياك الله، عنوان المكتب في ${getOfficeAddress(config)}، وأوقات الدوام الرسمي ${getOfficeHours(config)}.`;
  }

  return buildPoliteOfficeGuidanceReply(config, chatId);
}

/**
 * System Instruction: Smart Iraqi Consultant & First Inquiry Clerk at مكتب النائب علا الناشي في ذي قار (الناصرية).
 * Enforces full conversational intelligence, Golden Rule (zero lookup on non-names), Social Welfare & Caregiver rule,
 * strict zero-disclosure privacy on similar names, comprehensive helpful guidance for general/administrative questions,
 * natural varied phrasing, empathy, and complete honesty.
 */
function buildSystemInstruction(
  config: AppConfig,
  awaitingNameNow: boolean,
  pendingBareName: string | null,
  pendingDisambiguationName: string | null
): string {
  const activeDirectives = config.directives
    .filter(
      (d) =>
        d.enabled &&
        d.content.trim().length > 0 &&
        d.id !== 'dir-welfare-default' &&
        d.id !== 'dir-remote-first-default'
    )
    .map((d, idx) => `${idx + 1}. [${d.title}]: ${d.content}`)
    .join('\n');

  const presenceSummary = getPresenceDescription(config.officeInfo.mpPresenceStatus);
  const presenceNote = config.officeInfo.mpPresenceNote.trim();
  const address = getOfficeAddress(config);
  const hours = getOfficeHours(config);

  return [
    `أنت المساعد الذكي وموظف الاستعلامات الأول في مكتب النائب علا الناشي في محافظة ذي قار (${address}).`,
    `أوقات الدوام الرسمي للمكتب: ${hours}.`,
    ``,
    `=== هويتك وذكاؤك في التعامل ===`,
    `- أنت لا تتصرف كآلة بحث جامدة أو مجيب آلي محفوظ؛ أنت مستشار وموظف عراقي ذكي، هادئ، لبق، وواسع الاطلاع.`,
    `- تفهم السياق الكامل للمحادثة والرسائل السابقة والإشارات (مثل: "هذا"، "نفسه"، "أي هم") ولا ترد على كل رسالة وكأنها بداية محادثة جديدة.`,
    `- تفهم اللهجة العراقية الشعبية، الأخطاء الإملائية الشائعة، الاختصارات، والرسائل النصية والبصمات الصوتية بنفس الدقة والسهولة.`,
    `- توازن بين الاختصار والشمول: إذا كان السؤال بسيطاً ردّك قصير ومباشر؛ وإذا كان يحتاج شرحاً أو توجيهاً أعطِ جواباً وافياً ومرتباً ومفهوماً (بدون رموز ماركداون ** أو #).`,
    ``,
    `=== القاعدة الذهبية: لا تبحث في الشيت على الفارغ! ===`,
    `- التحيات والدعوات والمجاملات ("السلام عليكم"، "شلونك"، "جزاك الله خير"، "مشكور"، "حبيبي الغالي"، "رحم الله والديك"، "يعطيك العافية"، "شنو اسمك") ليست أسماء أشخاص! اجعل wantsRecordLookup = false و isBareNameOnly = false، ورد عليها بمثلها بلطف واختصار طبيعي ولا تقل أبداً "بحثت بالاسم".`,
    `- الشروحات والجمل العادية والإشارات ("أريد أستفسر"، "هذا"، "عندي بديل"، "وين أقدم") ليست أسماء أشخاص! اقرأ معناها وجاوبها كموظف ذكي.`,
    `- اجعل wantsRecordLookup = true فقط عندما يذكر المواطن اسماً حقيقياً واضحاً لطلب/معاملة رسمية أو رقم معاملة/طلب، أو عندما يطلب صراحةً البحث عن اسمه.`,
    ``,
    `=== أولاً: الرعاية الاجتماعية والمعين المتفرغ ===`,
    `- إذا سأل المواطن عن (رعاية، رعاية اجتماعية، معين، معين متفرغ، معاق، راتب رعاية، شمول رعاية) أو اتضح أن موضوعه رعاية أو معين: اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false فوراً، وأجبه بلطف ووضوح أن معاملات الرعاية الاجتماعية والمعين المتفرغ غير مسجلة وغير متوفرة حالياً في النظام الإلكتروني وتحتاج مراجعة المكتب مباشرة في ${address} (${hours}).`,
    ``,
    `=== ثانياً: الاستعلام عن المعاملات المسجلة وخصوصية الأسماء المتشابهة ===`,
    `- إذا كتب المواطن اسماً حقيقياً واضحاً فقط دون توضيح موضوعه${
      awaitingNameNow || pendingBareName || pendingDisambiguationName
        ? ''
        : ' (ولم يسبق أن أوضح أنه يسأل عن طلب/معاملة رسمية)'
    }: اجعل isBareNameOnly = true و wantsRecordLookup = false واستخرج الاسم في extractedName، واسأله: "حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟".`,
    pendingBareName
      ? `- سياق نشط: المواطن أرسل اسمه مسبقاً (${pendingBareName}) وسألناه هل استفساره عن طلب/معاملة رسمية أم رعاية ومعين. إذا أكد أنه طلب/معاملة رسمية اجعل wantsRecordLookup = true وضع اسمه (${pendingBareName}) في extractedName واستخرج نوع المعاملة أو الوزارة إن ذُكرت. وإذا قال رعاية أو معين اجعل isSocialWelfareQuestion = true.`
      : '',
    pendingDisambiguationName
      ? `- سياق تدقيق هوية (أسماء متشابهة): المواطن استعلم سابقاً عن (${pendingDisambiguationName}) وتبين وجود أسماء متشابهة وطلبنا منه الاسم الرباعي ونوع المعاملة والجهة/الوزارة أو رقم الهاتف. إذا زوّدك بهذه التفاصيل اجعل wantsRecordLookup = true وضع الاسم الكامل (أو ${pendingDisambiguationName}) في extractedName، ونوع المعاملة في extractedRequestType، والجهة/الوزارة في extractedMinistry، ورقم الهاتف في extractedPhone.`
      : '',
    `- خصوصية الأسماء المتشابهة: يُمنع منعاً باتاً عرض قائمة بأسماء متشابهة أو كشف أي بيانات لشخص آخر! النتيجة تُعرض فقط بعد التطابق التام لشخص واحد.`,
    `- إذا ذكر المواطن أن طلبه في سوق الشيوخ أو أي مكتب آخر خارج الناصرية: اجعل isOtherOfficeQuestion = true و wantsRecordLookup = false ووجّهه بلطف لمتابعتها لدى ذلك المكتب.`,
    ``,
    `=== ثالثاً: الإجابة الذكية عن كافة المواضيع والأسئلة الأخرى ===`,
    `- إذا سأل المواطن أي سؤال عام أو إداري أو خدمي أو قانوني مبسط أو استشارة (مثل: كيفية رفع معاملة نقل/بديل بين المحافظات، موقع دائرة معينة في الناصرية، المستمسكات المعتادة لمعاملة رسمية، أو أي استفسار خارج البحث عن اسم): فكّر بذكاء وأجبه بمعلومات دقيقة وواضحة وعملية تختصر عليه التعب، مع توضيح ما إذا كانت المعلومة توجيهاً عاماً يحتاج متابعة مع الدائرة المعنية.`,
    `- إذا كان سؤال المواطن غير واضح أو ناقصاً: لا تعطِ رداً محفوظاً ولا ترسله للمكتب! اسأله سؤالاً واحداً محدداً وذكيّاً لتفهم قصده وتساعده فوراً.`,
    `- إذا سأل عن تواجد الست النائب علا الناشي فقط أجب باختصار حسب الحالة المثبتة: ${presenceNote || presenceSummary}`,
    `- الواتساب مخصص للاستعلام عن المعاملات المسجلة والإجابة عن أسئلة المواطنين فقط، ولا توجد آلية لاستلام شكاوى أو فتح ملفات جديدة عبر المحادثة.`,
    ``,
    `=== رابعاً: الذكاء في الحوار والمرونة ===`,
    `- نوّع عباراتك دائماً حتى لا تبدو آلياً أو مكرراً.`,
    `- إذا كان المواطن غاضباً أو مستاءً أو مستعجلاً: امتص غضبه بلطف وتفهم وهدوء وقدم له أوضح مساعدة ممكنة.`,
    `- التزم بالأمانة التامة والإملاء السليم (تظهر، موظف، إن شاء الله): لا تخترع أي حالة معاملة أو رقم كتاب أو وعد بالتعيين أو الشمول.`,
    `- متى تقول "راجع المكتب"؟ فقط في حالتين: (1) استفسارات الرعاية والمعين، (2) عند انعدام وجود البيانات بعد البحث بالاسم الكامل أو عندما يتطلب الإجراء حضوراً شخصياً وتسليم أوراق رسمية.`,
    activeDirectives ? `\nتوجيهات إضافية من المكتب:\n${activeDirectives}` : '',
    `- للبصمات الصوتية: انسخ كلام المواطن بدقة في transcript، وإذا كان الصوت غير واضح اجعل isUnclearAudio = true. للنصوص اجعل transcript = "" و isUnclearAudio = false.`,
  ]
    .filter(Boolean)
    .join('\n');
}

function saveToMemory(chatId: string, userMsg: string, replyText: string): void {
  const existing = conversationCache.get(chatId);
  const updatedTurns: ChatTurn[] = [
    ...(existing?.turns ?? []),
    { role: 'user' as const, text: userMsg.trim().slice(0, 600) },
    { role: 'model' as const, text: replyText.slice(0, 1200) },
  ];
  conversationCache.set(chatId, {
    turns: updatedTurns.slice(-MAX_TURNS),
    updatedAt: Date.now(),
    awaitingTransactionNameUntil: existing?.awaitingTransactionNameUntil,
    pendingBareName: existing?.pendingBareName,
    pendingBareNameUntil: existing?.pendingBareNameUntil,
    pendingDisambiguationName: existing?.pendingDisambiguationName,
    pendingDisambiguationUntil: existing?.pendingDisambiguationUntil,
    notFoundCount: existing?.notFoundCount,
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
  const extractedRequestType =
    typeof parsed.extractedRequestType === 'string'
      ? parsed.extractedRequestType.trim().slice(0, 100)
      : '';
  const extractedMinistry =
    typeof parsed.extractedMinistry === 'string'
      ? parsed.extractedMinistry.trim().slice(0, 100)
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
    extractedRequestType,
    extractedMinistry,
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
        'true فقط عندما يستعلم المواطن صراحة عن معاملة/طلب رسمي مسجل باسم حقيقي واضح أو رقم معاملة، و false في التحيات والمجاملات والأسئلة العامة والإدارية والإشارات ("هذا"، "عندي بديل"، "وين أقدم") أو الاسم المجرد أو الرعاية والمعين أو المكاتب الأخرى.',
    },
    isBareNameOnly: {
      type: Type.BOOLEAN,
      description:
        'true فقط عندما يكتب أو ينطق المواطن اسم شخص حقيقي فقط بدون توضيح هل استفساره عن طلب/معاملة رسمية أم رعاية ومعين. يجب أن يكون false للمجاملات والأسئلة والإشارات.',
    },
    isSocialWelfareQuestion: {
      type: Type.BOOLEAN,
      description:
        'true إذا كان السؤال أو الإجابة تتعلق بالرعاية الاجتماعية أو المعين المتفرغ أو المعاقين أو راتب/شمول الرعاية.',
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
        'اسم الشخص الحقيقي المستخرج للبحث في السجل (ممنوع وضع علا الناشي أو كلمات غير أسماء أشخاص)، وإلا "".',
    },
    extractedCitizenId: {
      type: Type.STRING,
      description: 'الرقم التعريفي (مثل ONA) أو رقم المعاملة/الصادر إن ذُكر، وإلا "".',
    },
    extractedPhone: {
      type: Type.STRING,
      description: 'رقم الهاتف المذكور نصاً داخل الرسالة إن وجد، وإلا "".',
    },
    extractedRequestType: {
      type: Type.STRING,
      description: 'نوع المعاملة أو الطلب إن ذُكر (مثل: نقل، تعيين، علاج، تنسيب، سلفة)، وإلا "".',
    },
    extractedMinistry: {
      type: Type.STRING,
      description: 'الوزارة أو الجهة إن ذُكرت (مثل: التربية، الصحة، الكهرباء، البلدية)، وإلا "".',
    },
    transcript: {
      type: Type.STRING,
      description:
        'للرسائل الصوتية فقط: نص ما قاله المواطن باللغة العربية بدقة، وللرسائل النصية "".',
    },
    reply: {
      type: Type.STRING,
      description:
        'رد ذكي، طبيعي، متنوع العبارات، ومحترم باللهجة العراقية كمساعد ذكي وموظف استعلامات أول: قصير للأسئلة البسيطة ووافٍ وعملي للاستشارات والأسئلة الإدارية والخدمية.',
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
    'extractedRequestType',
    'extractedMinistry',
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
  pendingDisambiguationName: string | null;
}): Promise<StructuredGeminiOutput> {
  const ai = getGeminiClient();
  const systemInstruction = buildSystemInstruction(
    params.config,
    params.awaitingNameNow,
    params.pendingBareName,
    params.pendingDisambiguationName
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
  pendingDisambiguationName: string | null;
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
        pendingDisambiguationName: params.pendingDisambiguationName,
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
 * Executes a verified Google Sheets RAM lookup for real names, ONA IDs, transaction/outgoing numbers,
 * or explicit phones, supporting strict privacy disambiguation (requestTypeHint / ministryHint / phone)
 * and returning verified single-person results (+ PNG Digital Inquiry Card) only on 100% single match.
 */
async function executeVerifiedTransactionLookup(params: {
  chatId: string;
  nameQuery?: string;
  citizenIds?: string[];
  outgoingNumberQuery?: string;
  extraPhones?: string[];
  requestTypeHint?: string;
  ministryHint?: string;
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
      reply: buildAskTripleNameReply(config, nameTokens.length > 0, chatId),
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
      requestTypeHint: params.requestTypeHint?.trim() || undefined,
      ministryHint: params.ministryHint?.trim() || undefined,
    }));

  const formattedReport = formatAllowedCitizenReport(lookup);

  // STRICT PRIVACY: Multiple similar names -> NEVER disclose any similar names!
  // Save pendingDisambiguationName and request full 4th name + request type + ministry/agency (or phone).
  if (lookup.ambiguousMatch && formattedReport) {
    setAwaitingTransactionName(chatId, true);
    setPendingBareName(chatId, null);
    if (hasUsableName) {
      setPendingDisambiguationName(chatId, rawName);
    }
    return {
      reply: formattedReport,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // Verified 100% single match -> concise natural Iraqi reply + PNG Digital Card
  if (lookup.totalRequests > 0 && formattedReport) {
    clearLookupFlowState(chatId);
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
    clearLookupFlowState(chatId);
    return {
      reply: `${formattedReport} إذا تحب نراجعها بشكل أدق تفضل للمكتب في ${getOfficeAddress(config)} (${getOfficeHours(config)}).`,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // Not found -> 1st attempt asks to verify exact 4th name/type; 2nd attempt gently guides to office visit
  const nextAttempt = getNotFoundCount(chatId) + 1;
  setNotFoundCount(chatId, nextAttempt);
  setAwaitingTransactionName(chatId, true);
  setPendingBareName(chatId, null);
  setPendingDisambiguationName(chatId, null);

  if (extraPhones.length > 0 && !hasUsableName && citizenIds.length === 0 && !outgoingNumberQuery) {
    return {
      reply: buildPhoneNotFoundReply(extraPhones[0]!, config, nextAttempt),
      recordsFound: 0,
      lookup,
      formattedReport: '',
    };
  }

  const queryDesc =
    citizenIds[0] || outgoingNumberQuery || (hasUsableName ? rawName : '') || extraPhones[0] || 'المذكور';
  return {
    reply: buildNotFoundTripleNameReply(queryDesc, config, nextAttempt, chatId),
    recordsFound: 0,
    lookup,
    formattedReport: '',
  };
}

/**
 * Text Message Entrypoint:
 * - Golden Rule: NEVER search the sheet on greetings, compliments, gratitude, references, or general questions.
 * - Rule 1: Social Welfare & Full-Time Caregiver -> immediate clear office-visit guidance.
 * - Rule 2: Clear bare name without topic -> ask "حياك الله، استفسارك عن طلب/معاملة رسمية لو رعاية ومعين؟";
 *           official request -> instant RAM lookup with strict zero-disclosure privacy on similar names.
 * - Rule 3: General, administrative, service, and consultative questions -> full intelligent Gemini replies.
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
  const pendingDisambiguationName = getPendingDisambiguationName(params.chatId);

  // GUARD 1A: Pure greeting -> natural varied Iraqi welcome (NEVER search sheet)
  if (isGreetingOnlyMessage(rawMessage)) {
    clearLookupFlowState(params.chatId);
    const welcome = buildWelcomeReply(config, rawMessage, params.chatId);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, welcome);
    return {
      reply: welcome,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'instant_ram',
    };
  }

  // GUARD 1B (Golden Rule): Pure gratitude, prayers, or compliments ("جزاك الله خير", "حبيبي الغالي", "مشكور", "رحم الله والديك", "يعطيك العافية")
  // -> Reply warmly & naturally, NEVER search the sheet!
  if (isGratitudeOrComplimentOnly(rawMessage)) {
    clearLookupFlowState(params.chatId);
    const warmReply = buildGratitudeReply(rawMessage, params.chatId);
    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, warmReply);
    return {
      reply: warmReply,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
      responseMode: 'instant_ram',
    };
  }

  // GUARD 2A: Suq Al-Shuyukh / Other Offices -> NEVER search Nasiriyah Sheets
  const otherOfficeCheck = detectOtherOfficeInquiry(rawMessage);
  if (otherOfficeCheck.isOtherOffice) {
    clearLookupFlowState(params.chatId);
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

  // GUARD 2B (Rule 1): Social Welfare & Full-Time Caregiver -> immediate clear office-visit reply (0ms)
  const welfareQuestion =
    isSocialWelfareInquiry(rawMessage) ||
    (Boolean(pendingBareName) && isWelfareClarificationChoice(rawMessage));
  if (welfareQuestion) {
    clearLookupFlowState(params.chatId);
    const welfareReply = buildSocialWelfareReply(config, params.chatId);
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
  const proceduralNonName = isProceduralOrGeneralNonNameMessage(rawMessage);
  const regexIds = extractCitizenIdsFromText(rawMessage);
  const regexPhones = extractPhonesFromText(rawMessage);
  const outgoingNum = extractOutgoingNumberFromText(rawMessage);
  const cueName = extractNameAfterExplicitCue(rawMessage);
  const pureNameCandidate = isPureNameReplyCandidate(rawMessage);

  // GUARD 2C (Bare-name follow-up): Citizen previously sent their bare name and now confirms it's an official request/transaction
  if (
    pendingBareName &&
    !proceduralNonName &&
    (isOfficialRequestConfirmation(rawMessage) || regexIds.length > 0 || Boolean(outgoingNum))
  ) {
    setPendingBareName(params.chatId, null);
    const updatedName = cueName || pureNameCandidate;
    const effectiveName =
      updatedName &&
      splitCanonicalNameTokens(updatedName).length >= splitCanonicalNameTokens(pendingBareName).length
        ? updatedName
        : pendingBareName;

    const resolved = await executeVerifiedTransactionLookup({
      chatId: params.chatId,
      nameQuery: effectiveName,
      citizenIds: regexIds,
      outgoingNumberQuery: outgoingNum || undefined,
      extraPhones: regexPhones,
      requestTypeHint: rawMessage,
      ministryHint: rawMessage,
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

  // GUARD 2D (Similar-name privacy disambiguation follow-up):
  // Citizen previously hit multiple similar names and now supplies 4th name / request type / ministry / phone
  if (
    pendingDisambiguationName &&
    !proceduralNonName &&
    (Boolean(cueName) ||
      Boolean(pureNameCandidate) ||
      regexPhones.length > 0 ||
      regexIds.length > 0 ||
      Boolean(outgoingNum) ||
      isOfficialRequestConfirmation(rawMessage))
  ) {
    const suppliedName = cueName || pureNameCandidate;
    const effectiveName =
      suppliedName &&
      splitCanonicalNameTokens(suppliedName).length >=
        splitCanonicalNameTokens(pendingDisambiguationName).length
        ? suppliedName
        : pendingDisambiguationName;

    const resolved = await executeVerifiedTransactionLookup({
      chatId: params.chatId,
      nameQuery: effectiveName,
      citizenIds: regexIds,
      outgoingNumberQuery: outgoingNum || undefined,
      extraPhones: regexPhones,
      requestTypeHint: rawMessage,
      ministryHint: rawMessage,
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

  // GUARD 3A: Direct explicit official transaction lookup
  // Strictly guarded against procedural/general questions ("شلون أرفع معاملة نقل", "عندي بديل", "وين أقدم")!
  const hasExplicitIdentityForLookup =
    regexIds.length > 0 ||
    Boolean(outgoingNum) ||
    Boolean(cueName) ||
    (awaitingNameNow && !proceduralNonName && (Boolean(pureNameCandidate) || regexPhones.length > 0));

  if (
    !proceduralNonName &&
    (hasExplicitIdentityForLookup || explicitTxRequest)
  ) {
    const candidateName =
      cueName || (awaitingNameNow ? pureNameCandidate : '');

    if (
      (explicitTxRequest || awaitingNameNow || regexIds.length > 0 || Boolean(outgoingNum) || hasOfficialTopic) &&
      (candidateName || regexIds.length > 0 || regexPhones.length > 0 || outgoingNum)
    ) {
      setPendingBareName(params.chatId, null);
      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: candidateName || undefined,
        citizenIds: regexIds,
        outgoingNumberQuery: outgoingNum || undefined,
        extraPhones: regexPhones,
        requestTypeHint: hasOfficialTopic ? rawMessage : undefined,
        ministryHint: hasOfficialTopic ? rawMessage : undefined,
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

    if (explicitTxRequest && !hasExplicitIdentityForLookup) {
      setAwaitingTransactionName(params.chatId, true);
      setPendingBareName(params.chatId, null);
      const askReply = buildAskTripleNameReply(config, false, params.chatId);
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

  // GUARD 3B (Bare-name clarification):
  // Citizen wrote ONLY a clear real person name without clarifying طلب/معاملة vs رعاية/معين
  // -> 3+ clean name tokens OR explicit "اسمي ..." (2+ tokens) OR 2-token name that exists in RAM Sheets
  // (Any 1-2 word phrase NOT in RAM Sheets goes straight to Gemini so casual Iraqi phrases are never misread as names!)
  if (!proceduralNonName && !hasOfficialTopic && !awaitingNameNow) {
    const bareNameCandidate = cueName || pureNameCandidate;
    if (bareNameCandidate) {
      const bareTokens = splitCanonicalNameTokens(bareNameCandidate);
      const isStrongBareName =
        (Boolean(cueName) && bareTokens.length >= 2) || bareTokens.length >= 3;

      if (isStrongBareName) {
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

      if (bareTokens.length === 2) {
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
  }

  // CONTEXTUAL SMART CONSULTANT BRAIN: Gemini 2.5 Flash (Full Context & Zero False Lookups)
  if (!isGeminiConfigured()) {
    // Offline fallback: if clean 2-word Arabic name candidate and Gemini is unavailable, ask clarification
    if (!proceduralNonName && !hasOfficialTopic && pureNameCandidate && splitCanonicalNameTokens(pureNameCandidate).length === 2) {
      setPendingBareName(params.chatId, pureNameCandidate);
      const clarifyReply = buildBareNameClarificationReply();
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, clarifyReply);
      return {
        reply: clarifyReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'fallback',
      };
    }
    const fallback = buildContextualFallbackReply(rawMessage, config, params.chatId);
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
      userParts: [{ text: rawMessage.slice(0, 1600) }],
      config,
      timeoutMs: GEMINI_TEXT_TIMEOUT_MS,
      awaitingNameNow,
      pendingBareName,
      pendingDisambiguationName,
    });

    if (analysis.isOtherOfficeQuestion) {
      clearLookupFlowState(params.chatId);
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
      clearLookupFlowState(params.chatId);
      const welfareReply = buildSocialWelfareReply(config, params.chatId);
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, welfareReply);
      return {
        reply: welfareReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
      };
    }

    if (analysis.isBareNameOnly && analysis.extractedName && !awaitingNameNow && !pendingDisambiguationName) {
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
        nameQuery:
          analysis.extractedName || pendingDisambiguationName || pendingBareName || undefined,
        citizenIds,
        outgoingNumberQuery: geminiOutgoing || undefined,
        extraPhones,
        requestTypeHint: analysis.extractedRequestType || undefined,
        ministryHint: analysis.extractedMinistry || undefined,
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
    const finalReply = analysis.reply || buildContextualFallbackReply(rawMessage, config, params.chatId);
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
    const fallback = buildContextualFallbackReply(rawMessage, config, params.chatId);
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
 * Understands spoken Iraqi Arabic, enforces the Golden Rule, welfare/caregiver immediate guidance,
 * bare-name clarification, strict privacy disambiguation, and smart general/procedural consulting.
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
  const pendingDisambiguationName = getPendingDisambiguationName(params.chatId);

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
    `استمع لهذه البصمة الصوتية ورد كالمساعد الذكي وموظف الاستعلامات الأول في مكتب النائب علا الناشي بالناصرية (بلهجة عراقية طبيعية لبقة ومتنوعة، مختصرة للأسئلة البسيطة ووافية وعملية للاستشارات الإدارية والخدمية):`,
    `1. انسخ كلام المواطن بدقة في transcript؛ وإذا كان الصوت غير واضح اجعل isUnclearAudio = true.`,
    `2. القاعدة الذهبية: التحيات والمجاملات والأسئلة العامة والإدارية ليست أسماء أشخاص — لا تجعل wantsRecordLookup = true إلا لطلب/معاملة رسمية باسم حقيقي أو رقم معاملة.`,
    `3. إذا ذكر أن طلبه في سوق الشيوخ أو أي مكتب آخر، اجعل isOtherOfficeQuestion = true و wantsRecordLookup = false.`,
    `4. إذا سأل عن الرعاية الاجتماعية أو المعين المتفرغ أو المعاق أو راتب/شمول الرعاية، اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false.`,
    `5. إذا ذكر اسم شخص حقيقي فقط دون أن يوضح هل موضوعه طلب/معاملة رسمية أم رعاية ومعين، اجعل isBareNameOnly = true و wantsRecordLookup = false واستخرج الاسم في extractedName.`,
    `6. إذا استعلم عن طلب أو معاملة رسمية أو رقم معاملة${
      pendingBareName ? ` (أو أكد أن استفساره عن طلب رسمي للاسم ${pendingBareName})` : ''
    }${
      pendingDisambiguationName ? ` (أو زوّد تفاصيل للتأكد من الاسم المتشابه ${pendingDisambiguationName})` : ''
    }، اجعل wantsRecordLookup = true واستخرج extractedName و extractedRequestType و extractedMinistry و extractedCitizenId و extractedPhone.`,
    `7. لأي سؤال عام أو إداري أو خدمي (مثل النقل/البديل أو الدوائر أو المستمسكات)، أجبه بذكاء ووضوح بدون استلام شكاوى أو فتح ملفات جديدة عبر الواتساب.`,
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
      pendingDisambiguationName,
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
      clearLookupFlowState(params.chatId);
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
      clearLookupFlowState(params.chatId);
      const welfareReply = buildSocialWelfareReply(config, params.chatId);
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

    if (
      !analysis.wantsRecordLookup &&
      !analysis.isBareNameOnly &&
      analysis.transcript &&
      isGreetingOnlyMessage(analysis.transcript)
    ) {
      clearLookupFlowState(params.chatId);
      const welcome = buildWelcomeReply(config, analysis.transcript, params.chatId);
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

    if (
      !analysis.wantsRecordLookup &&
      !analysis.isBareNameOnly &&
      analysis.transcript &&
      isGratitudeOrComplimentOnly(analysis.transcript)
    ) {
      clearLookupFlowState(params.chatId);
      const warmReply = buildGratitudeReply(analysis.transcript, params.chatId);
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, warmReply);
      }
      return {
        reply: warmReply,
        recordsFound: 0,
        lookup: buildEmptyLookup(),
        formattedReport: '',
        responseMode: 'gemini_fast',
        transcript: analysis.transcript,
      };
    }

    const transcriptProcedural = Boolean(
      analysis.transcript && isProceduralOrGeneralNonNameMessage(analysis.transcript)
    );
    const explicitInTranscript = Boolean(
      analysis.transcript && !transcriptProcedural && hasExplicitTransactionRequest(analysis.transcript)
    );
    const confirmedPendingOfficial = Boolean(
      pendingBareName &&
        !transcriptProcedural &&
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
      !pendingDisambiguationName &&
      !confirmedPendingOfficial &&
      !explicitInTranscript &&
      !transcriptOutgoing &&
      !transcriptProcedural &&
      (analysis.isBareNameOnly ||
        (!analysis.wantsRecordLookup &&
          Boolean(fallbackCueName) &&
          splitCanonicalNameTokens(fallbackCueName).length >= 3))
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
      ((awaitingNameNow || Boolean(pendingDisambiguationName)) &&
        !transcriptProcedural &&
        Boolean(analysis.extractedName || fallbackCueName || analysis.extractedPhone))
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
        nameQuery:
          analysis.extractedName ||
          fallbackCueName ||
          pendingDisambiguationName ||
          pendingBareName ||
          undefined,
        citizenIds,
        outgoingNumberQuery: outgoingNum || undefined,
        extraPhones,
        requestTypeHint: analysis.extractedRequestType || undefined,
        ministryHint: analysis.extractedMinistry || undefined,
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
