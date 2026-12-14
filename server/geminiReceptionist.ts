import { GoogleGenAI, Type } from '@google/genai';
import { getConfig } from './configStore.ts';
import {
  buildPublicCardUrl,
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
  cardUrl?: string;
}

const GEMINI_FAST_MODEL = 'gemini-2.5-flash';
const GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

const conversationCache = new Map<string, ConversationMemory>();
const MEMORY_TTL_MS = 30 * 60 * 1000;
const AWAITING_NAME_TTL_MS = 5 * 60 * 1000;
const MAX_TURNS = 6;
const GEMINI_TEXT_TIMEOUT_MS = 6000;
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
  return config.officeInfo.officeName?.trim() || 'مكتب النائب علا الناشي';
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
 * Rule 1: Detects EXPLICIT intent to inquire/search about a transaction or interview.
 * A casual name, PushName, or general chat MUST NEVER trigger a transaction search.
 */
export function hasExplicitTransactionRequest(rawText: string): boolean {
  const norm = normalizeArabicText(rawText);
  if (!norm) return false;

  // Social welfare is never searched in Google Sheets
  if (isSocialWelfareInquiry(rawText)) {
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
 * Strictly enforces Rule 4: removes any accidental "مساعد" / "موظف" / "بوت" / AI references
 * so every single outgoing message speaks directly on behalf of "مكتب النائب علا الناشي".
 */
function enforceOfficePersonaSanitizer(text: string, config: AppConfig): string {
  const officeName = getOfficeName(config);
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/وياك\s+مساعد\s+مكتب\s+النائب\s+علا\s+الناشي/g, `وياك ${officeName}`)
    .replace(/أنا\s+مساعد\s+مكتب\s+النائب\s+علا\s+الناشي/g, `وياك ${officeName}`)
    .replace(/انا\s+مساعد\s+مكتب\s+النائب\s+علا\s+الناشي/g, `وياك ${officeName}`)
    .replace(/مساعد\s+مكتب\s+النائب\s+علا\s+الناشي/g, officeName)
    .replace(/مساعد\s+النائب\s+علا\s+الناشي/g, officeName)
    .replace(/مساعد\s+النائب/g, officeName)
    .replace(/مساعد\s+المكتب/g, officeName)
    .replace(/أنا\s+المساعد/g, `وياك ${officeName}`)
    .replace(/انا\s+المساعد/g, `وياك ${officeName}`)
    .replace(/أنا\s+موظف\s+استعلامات/g, `وياك ${officeName}`)
    .replace(/انا\s+موظف\s+استعلامات/g, `وياك ${officeName}`)
    .replace(/أنا\s+موظف/g, `وياك ${officeName}`)
    .replace(/انا\s+موظف/g, `وياك ${officeName}`)
    .replace(/موظف\s+استعلامات/g, officeName)
    .trim();
}

// --- Polished Iraqi Office Reply Templates (Rule 4 & Rule 5) ---

function buildWelcomeReply(config: AppConfig): string {
  return `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}، تفضل شلون نكدر نخدمك؟`;
}

function buildAskTripleNameReply(config: AppConfig, gaveIncompleteName = false): string {
  if (gaveIncompleteName) {
    return [
      `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
      `الاسم المرسل غير مكتمل (ثنائي أو ناقص)، وحفاظاً على خصوصية بيانات المراجعين لا يمكننا البحث إلا بالاسم الثلاثي الكامل.`,
      `يرجى كتابة الاسم الثلاثي الكامل كما هو مسجل في المكتب (مثال: أحمد علي حسين) حتى نتحقق من طلبك فوراً.`,
    ].join('\n');
  }
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `للتحقق من حالة معاملتك بدقة، يرجى كتابة الاسم الثلاثي الكامل كما هو مسجل في المكتب (مثال: أحمد علي حسين) حتى نبحثلك عن طلبك فوراً.`,
  ].join('\n');
}

function buildNotFoundTripleNameReply(queryDesc: string, config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `بحثنا في سجلات المكتب عن الاسم الثلاثي (${queryDesc}) ولم نجد حالياً طلباً مطابقاً بنسبة تامة.`,
    `يرجى التأكد من كتابة الاسم الثلاثي الكامل تماماً كما هو مسجل في المكتب، أو مراجعة مقر المكتب مباشرة:`,
    `• العنوان: ${getOfficeAddress(config)}.`,
    `• أوقات التواجد: ${getOfficeHours(config)}.`,
  ].join('\n');
}

function buildPhoneNotFoundReply(phoneDisplay: string, config: AppConfig): string {
  const formattedPhone = phoneDisplay.startsWith('7') ? `0${phoneDisplay}` : phoneDisplay;
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `لم نجد حالياً طلباً مسجلاً مطابقاً لرقم الهاتف (${formattedPhone}) تحديداً.`,
    `يرجى تزويدنا بالاسم الثلاثي الكامل كما هو مسجل في المكتب للتحقق، أو مراجعة مقر المكتب مباشرة:`,
    `• العنوان: ${getOfficeAddress(config)}.`,
    `• أوقات التواجد: ${getOfficeHours(config)}.`,
  ].join('\n');
}

function buildSocialWelfareReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `نود التوضيح بلطف أن ملف الرعاية الاجتماعية غير مربوط حالياً ضمن بيانات النظام المتاحة، ولا تتوفر متابعة إلكترونية لأسماء الرعاية عبر هذه المحادثة.`,
    ``,
    `المستمسكات الأساسية المطلوبة عادةً لمعاملات الرعاية الاجتماعية:`,
    `• البطاقة الوطنية الموحدة (أو هوية الأحوال المدنية وشهادة الجنسية) لجميع أفراد الأسرة.`,
    `• بطاقة السكن.`,
    `• البطاقة التموينية.`,
    `• المستمسكات الداعمة حسب الحالة (شهادة الوفاة للأرامل، عقد الطلاق للمطلقات، التقرير الطبي لذوي الإعاقة أو الأمراض المزمنة، أو تأييد السكن عند الطلب).`,
    ``,
    `يرجى مراجعة مقر المكتب مباشرة للاستفسار واستكمال الإجراءات:`,
    `• العنوان: ${getOfficeAddress(config)}.`,
    `• أوقات التواجد: ${getOfficeHours(config)}.`,
  ].join('\n');
}

function buildPoliteOfficeGuidanceReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `نعتذر منك، هذا الموضوع يحتاج متابعة مباشرة داخل مقر المكتب حتى نخدمك بالشكل الصحيح والدقيق.`,
    `• العنوان: ${getOfficeAddress(config)}.`,
    `• أوقات التواجد: ${getOfficeHours(config)}.`,
  ].join('\n');
}

function buildVoiceFallbackReply(config: AppConfig): string {
  return [
    `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
    `وصلت رسالتك الصوتية، لكن تعذر سماعها بوضوح حالياً.`,
    `تفضل اكتب سؤالك كتابةً (أو اكتب طلب الاستعلام مع الاسم الثلاثي الكامل إذا كانت رسالتك تخص معاملة) وبالخدمة إن شاء الله.`,
  ].join('\n');
}

function buildContextualFallbackReply(messageText: string, config: AppConfig): string {
  if (isSocialWelfareInquiry(messageText)) {
    return buildSocialWelfareReply(config);
  }

  if (isGreetingOnlyMessage(messageText)) {
    return buildWelcomeReply(config);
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
    return [
      `أهلاً وسهلاً بك، وياك ${getOfficeName(config)}.`,
      presenceLine,
      `• العنوان: ${getOfficeAddress(config)}.`,
      `• أوقات التواجد: ${getOfficeHours(config)}.`,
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
      `• أوقات التواجد: ${getOfficeHours(config)}.`,
      `أهلاً وسهلاً بك بالخدمة دائماً.`,
    ].join('\n');
  }

  if (
    norm.includes('مشكور') ||
    norm.includes('شكرا') ||
    norm.includes('رحم الله') ||
    norm.includes('تسلم') ||
    norm.includes('بارك الله')
  ) {
    return `حياك الله وبارك الله بك، تسلم على كلامك الطيب وإحنا دائماً بالخدمة في ${getOfficeName(config)}.`;
  }

  return buildPoliteOfficeGuidanceReply(config);
}

/**
 * System Instruction enforcing ALL strict rules:
 * 1. Direct office voice ("مكتب النائب علا الناشي") — strictly NO "مساعد", "موظف", "بوت", "AI".
 * 2. Strict privacy: NEVER trigger record lookup unless citizen explicitly asks about a transaction/interview.
 * 3. Social Welfare is NOT linked in system -> clarify politely + list documents + office address & hours.
 * 4. Strict MP presence rule: NEVER mention MP presence unless asked.
 * 5. Unknown cases -> never guess or promise; direct to office with exact address & working hours.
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
    `أنت تتحدث مباشرة بلسان "${officeName}" في الناصرية بأسلوب عراقي مهذب، رسمي، دافئ، ومنظم.`,
    ``,
    `1. قواعد الهوية والأسلوب الصارمة جداً:`,
    `- ممنوع منعاً باتاً استخدام كلمات مثل "أنا المساعد"، "مساعد المكتب"، "مساعد النائب"، "أنا موظف"، "موظف استعلامات"، أو أي إشارة لكونك بوت أو ذكاء اصطناعي أو رد آلي.`,
    `- تحدث دائماً بلسان المكتب مباشرة، ومثال الترحيب المعتمد: "أهلاً وسهلاً بك، وياك ${officeName}، تفضل شلون نكدر نخدمك؟".`,
    `- إذا سألك أحد هل أنت بوت أو رد آلي، أجب بلطف: "أهلاً وسهلاً بك، وياك ${officeName}، تفضل شلون نكدر نخدمك؟".`,
    `- صغ ردوداً مرتبة، واضحة، ومختصرة بدون رموز ماركداون أو نجوم مزدوجة (**)، ولا تذكر أبداً أسماء أنظمة داخلية مثل Google Sheets أو Supabase.`,
    ``,
    `2. قاعدة البحث الصارمة وحماية خصوصية البيانات:`,
    `- يُمنع منعاً باتاً جعل wantsRecordLookup = true لمجرد أن الشخص ذكر اسمه عرضاً أو كتب جملة عادية أو تحية.`,
    `- اجعل wantsRecordLookup = true فقط في حالتين:`,
    `  أ) إذا طلب المواطن صراحةً الاستعلام أو البحث عن معاملته أو طلبه أو مقابلته (مثل: "أريد أبحث عن طلبي اسمي..."، "استفسار عن معاملتي..."، "وين وصلت معاملتي...").`,
    awaitingNameNow
      ? `  ب) المحادثة حالياً بانتظار الاسم الثلاثي الكامل من المواطن لاستكمال استعلامه السابق عن معاملته، فإذا أرسل اسمه أو رقمه اجعل wantsRecordLookup = true.`
      : `  ب) أو ذكر رقم تعريفي ONA مع طلب متابعة واضح.`,
    `- استخرج الاسم الكامل الصافي فقط من نص الرسالة في extractedName (ممنوع وضع اسم "علا الناشي" أو أي كلمات زائدة).`,
    `- إذا طلب المواطن الاستعلام عن معاملته وذكر اسماً ثنائياً أو ناقصاً أو لم يذكر اسمه، اطلب منه بلطف كتابة الاسم الثلاثي الكامل كما هو مسجل في المكتب.`,
    ``,
    `3. قاعدة ملف الرعاية الاجتماعية (مهم جداً):`,
    `- بيانات الرعاية الاجتماعية غير مسجلة وغير مربوطة في النظام حالياً.`,
    `- إذا سأل المواطن عن الرعاية الاجتماعية أو عن مستمسكاتها، اجعل isSocialWelfareQuestion = true واجعل wantsRecordLookup = false دائماً (ممنوع البحث عنها في المعاملات).`,
    `- وضّح بلطف أن ملف الرعاية غير مربوط ضمن بيانات النظام المتاحة حالياً، واذكر له المستمسكات المطلوبة بوضوح وترتيب (البطاقة الوطنية الموحدة أو هوية الأحوال وشهادة الجنسية لأفراد الأسرة، بطاقة السكن، البطاقة التموينية، والمستمسكات الداعمة حسب الحالة مثل شهادة الوفاة للأرامل أو عقد الطلاق للمطلقات أو التقرير الطبي لذوي الإعاقة)، ثم وجّهه لمراجعة مقر المكتب مع ذكر العنوان وأوقات التواجد.`,
    ``,
    `4. قاعدة تواجد الست النائب علا الناشي:`,
    `- ممنوع ذكر حالة تواجد الست النائب علا الناشي تلقائياً إذا لم يسأل المواطن عنها.`,
    `- اذكرها فقط إذا سأل عن تواجدها أو مقابلتها، حسب الحالة المثبتة حالياً: ${presenceNote || presenceSummary}`,
    ``,
    `5. الأسئلة العامة والحالات غير المعروفة:`,
    `- أجب بدقة واختصار مفيد عن الأسئلة العامة أو الإجراءات الإدارية الواضحة.`,
    `- إذا سأل المواطن عن أمر غير متوفر في بيانات المكتب أو يحتاج تدخلاً مباشراً أو لا تعرف إجابته الدقيقة، لا تخمّن ولا تعطِ وعوداً أبداً، بل اعتذر بلطف ووجّهه لمراجعة مقر المكتب:`,
    `  * العنوان: ${address}.`,
    `  * أوقات التواجد: ${hours}.`,
    ``,
    `6. التوجيهات والأوامر الفعّالة من لوحة التحكم (افهم معناها وطبّقها سياقياً):`,
    config.customInstructions.trim() ? `- ${config.customInstructions.trim()}` : '',
    activeDirectives ? `${activeDirectives}` : '',
    ``,
    `7. للرسائل الصوتية (البصمات): ضع نصاً عربياً دقيقاً لما قاله المواطن في transcript، وللرسائل النصية اترك transcript فارغاً "".`,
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
  const wantsRecordLookup = !isSocialWelfareQuestion && parsed.wantsRecordLookup === true;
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
        'true فقط إذا طلب المواطن صراحةً البحث أو الاستعلام عن معاملته أو مقابلته (أو أرسل اسمه استجابةً لطلب المكتب السابق)، و false تماماً في التحيات والرسائل العابرة وأسئلة الرعاية الاجتماعية.',
    },
    isSocialWelfareQuestion: {
      type: Type.BOOLEAN,
      description:
        'true إذا كان السؤال يتعلق بملف الرعاية الاجتماعية أو شبكة الحماية الاجتماعية أو مستمسكاتها.',
    },
    extractedName: {
      type: Type.STRING,
      description:
        'الاسم الكامل الصافي المستخرج من رسالة المواطن فقط عند طلبه البحث عن معاملة، وإلا "".',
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
        'الرد العراقي الرسمي المهذب بلسان مكتب النائب علا الناشي مباشرة (ممنوع كلمة مساعد أو موظف أو بوت).',
    },
  },
  required: [
    'wantsRecordLookup',
    'isSocialWelfareQuestion',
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
  cardUrl?: string;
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

  // Exact 100% match found -> issue secure Digital Inquiry Card & render customizable WhatsApp message
  if (lookup.totalRequests > 0 && formattedReport) {
    setAwaitingTransactionName(chatId, false);
    const card = createDigitalInquiryCard(lookup, config);
    const cardUrl = buildPublicCardUrl(card.id);
    const replyWithCard = renderWhatsAppCardReply(lookup, card, cardUrl, config);
    return {
      reply: replyWithCard,
      recordsFound: lookup.totalRequests,
      lookup,
      formattedReport,
      cardId: card.id,
      cardUrl,
    };
  }

  // Registered in inquiries directory only
  if (lookup.registeredInInquiriesOnly && formattedReport) {
    setAwaitingTransactionName(chatId, false);
    return {
      reply: `${formattedReport}\nإذا قدمت طلباً جديداً وتحب متابعته، يمكنك تزويدنا بالرقم التعريفي (ONA) أو مراجعة مقر المكتب:\n• العنوان: ${getOfficeAddress(config)}.\n• أوقات التواجد: ${getOfficeHours(config)}.`,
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
  // GUARD 1: Pure greeting (from 2nd message onward) -> instant office welcome
  // =========================================================================
  if (isGreetingOnlyMessage(rawMessage)) {
    setAwaitingTransactionName(params.chatId, false);
    const welcome = buildWelcomeReply(config);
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
  // GUARD 2: Explicit Transaction Inquiry OR Follow-up Reply to "Write Triple Name"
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
        cardUrl: resolved.cardUrl,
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

    // Rule 2 Hard Guard: Social welfare NEVER queries Google Sheets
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
        cardUrl: resolved.cardUrl,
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
    `استمع بعناية إلى هذه الرسالة الصوتية (البصمة) المرسلة باللهجة العراقية.`,
    `1. اكتب نصاً عربياً دقيقاً لما قاله المواطن في حقل transcript.`,
    `2. إذا طلب المواطن صراحةً البحث أو الاستعلام عن معاملته أو مقابلته (وليس الرعاية الاجتماعية)، اجعل wantsRecordLookup = true واستخرج الاسم الكامل أو رقم ONA أو الهاتف من كلامه فقط.`,
    `3. إذا كان يسأل عن الرعاية الاجتماعية أو مستمسكاتها، اجعل isSocialWelfareQuestion = true و wantsRecordLookup = false.`,
    `4. أجب دائماً بلسان مكتب النائب علا الناشي مباشرة (ممنوع كلمة مساعد أو موظف أو بوت).`,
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

    const transcriptText = analysis.transcript || '[رسالة صوتية]';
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

    if (analysis.wantsRecordLookup) {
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

      const resolved = await executeVerifiedTransactionLookup({
        chatId: params.chatId,
        nameQuery: analysis.extractedName || undefined,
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
        cardUrl: resolved.cardUrl,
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
