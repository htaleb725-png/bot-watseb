import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { getConfig } from './configStore.ts';
import {
  extractCitizenIdsFromText,
  extractPhonesFromText,
  findMentionedNameInRamIndex,
  formatAllowedCitizenReport,
  lookupCitizenInGoogleSheets,
  normalizeArabicText,
  normalizeCanonicalPhone,
  normalizeCitizenId,
} from './googleSheetsLookup.ts';
import type { AppConfig, CitizenLookupBundle, MpPresenceStatus } from './types.ts';

interface ChatTurn {
  role: 'user' | 'model';
  text: string;
}

interface ConversationMemory {
  turns: ChatTurn[];
  updatedAt: number;
}

interface StructuredGeminiOutput {
  wantsRecordLookup: boolean;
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
}

const conversationCache = new Map<string, ConversationMemory>();
const MEMORY_TTL_MS = 30 * 60 * 1000;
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

function getPresenceDescription(status: MpPresenceStatus): string {
  switch (status) {
    case 'present':
      return 'الست النائب علا الناشي متواجدة حالياً في المكتب في الناصرية.';
    case 'absent':
      return 'الست النائب علا الناشي غير متواجدة حالياً.';
    case 'baghdad':
      return 'الست النائب علا الناشي غير متواجدة حالياً (متواجدة في بغداد لالتزامات مجلس النواب).';
    case 'delegated':
      return 'الست النائب علا الناشي غير متواجدة حالياً، والكادر الإداري يتولى استقبال المراجعين والطلبات.';
  }
}

function isMpNameReference(name: string): boolean {
  const norm = normalizeArabicText(name);
  if (!norm) return true;
  return (
    norm === 'علا الناشي' ||
    norm.includes('علا الناشي') ||
    norm === 'الست علا' ||
    norm === 'النائب علا' ||
    norm === 'الحجيه علا' ||
    norm === 'مكتب النائب'
  );
}

// Words that can precede "الله" inside real Iraqi personal names (e.g., عبد الله، نصر الله، سعد الله)
const COMPOUND_ALLAH_PREFIXES = new Set(
  [
    'عبد',
    'نصر',
    'سعد',
    'فضل',
    'عطا',
    'عطاء',
    'خلف',
    'رزق',
    'حبيب',
    'عوض',
    'فتح',
    'نعمه',
    'هبه',
    'ضيف',
    'جار',
    'فرج',
    'خير',
    'امر',
    'روح',
    'امان',
    'حفظ',
  ].map((w) => normalizeArabicText(w))
);

// Words that disqualify a raw message from being a PURE standalone citizen name (forces Gemini contextual brain instead!)
const NON_NAME_WORDS = new Set(
  [
    'شلون',
    'شلونك',
    'شلونكم',
    'شخبارك',
    'شخباركم',
    'بيش',
    'وين',
    'وينكم',
    'وينها',
    'شوكت',
    'يمته',
    'متى',
    'ليش',
    'شنو',
    'شصار',
    'شكو',
    'كيف',
    'كم',
    'هل',
    'اين',
    'ماذا',
    'لماذا',
    'منو',
    'ياهو',
    'يا',
    'اكدر',
    'اقدر',
    'تكدر',
    'تگدر',
    'تقدر',
    'تگدرون',
    'تقدرون',
    'نكدر',
    'نگدر',
    'اريد',
    'ردت',
    'رايد',
    'اريدن',
    'اجي',
    'اجيكم',
    'اجيلكم',
    'نجي',
    'نجيكم',
    'تجي',
    'يجي',
    'جاي',
    'جايه',
    'جايين',
    'ازوركم',
    'امركم',
    'تطلعون',
    'تطلع',
    'يطلع',
    'تفتحون',
    'تفتح',
    'يفتح',
    'تعزلون',
    'تعزل',
    'يعزل',
    'مفتوح',
    'مفتوحين',
    'معزل',
    'معزلين',
    'مغلق',
    'اشوف',
    'اشوفك',
    'اشوفكم',
    'اشوفها',
    'شوف',
    'شوفلي',
    'شوفولي',
    'شيكلي',
    'شيكولي',
    'ابحث',
    'دورلي',
    'تاكدلي',
    'اعرف',
    'اسال',
    'استفسر',
    'استفسار',
    'استعلام',
    'اقابل',
    'اقابلها',
    'اقدم',
    'قدمت',
    'تقديم',
    'مقدم',
    'اوصل',
    'نوصل',
    'احجز',
    'انتظر',
    'منتظر',
    'احبك',
    'احبكم',
    'احبج',
    'حبك',
    'اعشقك',
    'تعبت',
    'تعبان',
    'تعبانين',
    'مليت',
    'ضجت',
    'ضايج',
    'تاخرت',
    'طولت',
    'اتاخرت',
    'زهقت',
    'شكوى',
    'مشكله',
    'مناشده',
    'فدوه',
    'حبيبي',
    'قلبي',
    'عمري',
    'غالي',
    'الغالين',
    'عيني',
    'مشكور',
    'مشكورين',
    'شكرا',
    'جزيلا',
    'تسلم',
    'تسلمون',
    'يسلمو',
    'عاشت',
    'ايدك',
    'ايدكم',
    'رحم',
    'والديك',
    'والديكم',
    'بارك',
    'يحفظك',
    'يحفظكم',
    'يخليك',
    'يخليكم',
    'عافيه',
    'العافيه',
    'يعطيكم',
    'اسف',
    'عفوا',
    'السلام',
    'سلام',
    'عليكم',
    'وعليكم',
    'ورحمه',
    'وبركاته',
    'مرحبا',
    'اهلا',
    'وسهلا',
    'هلا',
    'هلو',
    'صباح',
    'مساء',
    'الخير',
    'بالخير',
    'النور',
    'الورد',
    'تحيه',
    'طيبه',
    'حياك',
    'حياكم',
    'اخي',
    'اختي',
    'اخويه',
    'خويه',
    'اخوي',
    'اخواني',
    'استاذ',
    'استاذي',
    'حجي',
    'الحجيه',
    'حجيه',
    'بلا',
    'زحمه',
    'ممكن',
    'لو',
    'سمحت',
    'سمحتم',
    'يوم',
    'اليوم',
    'باجر',
    'غدا',
    'امس',
    'البارحه',
    'الجمعه',
    'السبت',
    'الاحد',
    'الاثنين',
    'الثلاثاء',
    'الاربعاء',
    'الخميس',
    'اسبوع',
    'شهر',
    'سنه',
    'ساعه',
    'الساعه',
    'الصبح',
    'صباحا',
    'الظهر',
    'ظهرا',
    'العصر',
    'الليل',
    'وقت',
    'اوقات',
    'ساعات',
    'دوام',
    'الدوام',
    'تداوم',
    'تداومون',
    'مكتب',
    'المكتب',
    'مكتبكم',
    'بالمكتب',
    'للمكتب',
    'عنوان',
    'العنوان',
    'عنوانكم',
    'مكان',
    'المكان',
    'مكانكم',
    'موقع',
    'الموقع',
    'موقعكم',
    'صاير',
    'يقع',
    'الناصريه',
    'بالناصريه',
    'الشموخ',
    'تينا',
    'بغداد',
    'الست',
    'النائب',
    'النائبه',
    'علا',
    'الناشي',
    'موجود',
    'موجوده',
    'متواجد',
    'متواجده',
    'عندي',
    'عندكم',
    'يمكم',
    'عدنا',
    'لدي',
    'لديكم',
    'معامله',
    'معاملتي',
    'معاملته',
    'معاملتها',
    'معاملات',
    'طلب',
    'طلبي',
    'طلبه',
    'طلبها',
    'طلبات',
    'مقابله',
    'مقابلتي',
    'لقاء',
    'باسم',
    'الاسم',
    'اسمي',
    'اسمه',
    'اسمها',
    'اسم',
    'انا',
    'اني',
    'نحن',
    'احنا',
    'صار',
    'صاير',
    'وصلت',
    'وصل',
    'حاله',
    'وضع',
    'موضوع',
    'بخصوص',
    'استلام',
    'الاستلام',
    'صادر',
    'كتاب',
    'رقم',
    'الرقم',
    'التعريفي',
    'هاتف',
    'تلفون',
    'موبايل',
    'وزاره',
    'الوزاره',
    'التربيه',
    'الصحه',
    'الداخليه',
    'الدفاع',
    'الكهرباء',
    'العمل',
    'الرعايه',
    'التقاعد',
    'تعيين',
    'نقل',
    'تنسيب',
    'علاج',
    'قرض',
    'مساعده',
    'توسط',
    'مستمسكات',
    'الشروط',
    'المواطن',
    'المواطنه',
    'صاحب',
    'الطلب',
    'المرحوم',
    'الحاج',
    'السيد',
    'والدي',
    'والدتي',
    'ابوي',
    'امي',
    'ابني',
    'بنتي',
    'زوجي',
    'زوجتي',
    'اكو',
    'ماكو',
    'والله',
    'بس',
    'نعم',
    'لا',
    'بلي',
    'زين',
    'خوش',
    'كلش',
    'هواي',
    'هوايه',
    'شويه',
    'هسه',
    'حاليا',
    'بعد',
    'بعدني',
    'تمام',
    'اوكي',
    'ماشي',
    'يلا',
    'طيب',
    'صدك',
    'يمعود',
    'في',
    'من',
    'على',
    'عن',
    'الى',
    'مع',
    'ويه',
    'مال',
    'مالت',
    'مالتي',
    'هذا',
    'هذه',
    'هاي',
    'ذاك',
    'هنا',
    'هناك',
    'جديد',
    'جديده',
    'موعد',
  ].map((w) => normalizeArabicText(w))
);

function isTokenDisqualifiedFromName(normToken: string, prevNormToken?: string): boolean {
  if (!normToken || normToken.length < 2) return true;
  if (normToken === 'الله') {
    return !(prevNormToken && COMPOUND_ALLAH_PREFIXES.has(prevNormToken));
  }
  return NON_NAME_WORDS.has(normToken);
}

/**
 * Pure standalone 3-6 word Arabic citizen name (e.g. "علي حسين كاظم المالكي")
 * -> 0ms direct RAM lookup without touching Gemini API.
 */
function detectPureStandaloneArabicName(rawMessage: string): string | undefined {
  if (/[?؟!0-9٠-٩۰-۹]/.test(rawMessage)) {
    return undefined;
  }

  const trimmed = rawMessage.trim();
  if (!/^[\u0600-\u06FF\s]+$/.test(trimmed)) {
    return undefined;
  }

  const rawWords = trimmed.split(/\s+/).filter((w) => w.length >= 2);
  if (rawWords.length < 3 || rawWords.length > 6) {
    return undefined;
  }

  const normWords = rawWords.map((w) => normalizeArabicText(w));
  for (let i = 0; i < normWords.length; i += 1) {
    const token = normWords[i] ?? '';
    const prev = i > 0 ? normWords[i - 1] : undefined;
    if (isTokenDisqualifiedFromName(token, prev)) {
      return undefined;
    }
  }

  const candidate = rawWords.join(' ');
  return isMpNameReference(candidate) ? undefined : candidate;
}

/**
 * Pure standalone ONA ID (e.g. "ONA-10005") or standalone phone number (e.g. "07801234567")
 * -> 0ms direct RAM lookup without touching Gemini API.
 */
function detectPureDirectDataQuery(rawMessage: string): {
  type: 'name' | 'citizen_id' | 'phone' | 'none';
  value?: string;
} {
  const trimmed = rawMessage.trim();
  if (!trimmed) return { type: 'none' };

  const ids = extractCitizenIdsFromText(trimmed);
  if (ids.length === 1 && trimmed.replace(/\s+/g, '').length <= 24) {
    const remainder = trimmed
      .replace(/\bONA[\s_-]?[A-Za-z0-9-]{2,32}\b/gi, '')
      .replace(/[^\p{L}\p{N}]/gu, '')
      .trim();
    if (remainder.length === 0) {
      return { type: 'citizen_id', value: ids[0] };
    }
  }

  const phones = extractPhonesFromText(trimmed);
  if (phones.length === 1) {
    const remainder = trimmed.replace(/[0-9٠-٩۰-۹+\-\s().]/g, '').trim();
    if (remainder.length === 0) {
      return { type: 'phone', value: phones[0] };
    }
  }

  const pureName = detectPureStandaloneArabicName(trimmed);
  if (pureName) {
    return { type: 'name', value: pureName };
  }

  return { type: 'none' };
}

function sanitizeExtractedName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || isMpNameReference(trimmed)) return '';
  const words = trimmed
    .replace(/[^\u0600-\u06FF\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length >= 2);

  const valid: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const norm = normalizeArabicText(w);
    const prev = valid.length > 0 ? normalizeArabicText(valid[valid.length - 1]!) : undefined;
    if (isTokenDisqualifiedFromName(norm, prev)) {
      if (valid.length >= 2) break;
      continue;
    }
    valid.push(w);
    if (valid.length >= 5) break;
  }

  if (valid.length < 2) return '';
  const candidate = valid.join(' ');
  return isMpNameReference(candidate) ? '' : candidate;
}

function sanitizeWhatsAppText(text: string): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .trim();
}

function buildNotFoundReply(queryDesc: string, config: AppConfig): string {
  return `حياك الله أخي الكريم، بحثنا في سجل المكتب عن (${queryDesc}) ولم نجد حالياً طلباً مسجلاً مطابقاً.\nيرجى التأكد من كتابة الاسم الرباعي الكامل أو الرقم التعريفي (ONA) أو رقم الهاتف المسجل بالطلب، أو مراجعة المكتب في ${config.officeInfo.address} (${config.officeInfo.workingHours}).`;
}

function buildPhoneNotFoundReply(phoneDisplay: string, config: AppConfig): string {
  const formattedPhone = phoneDisplay.startsWith('7') ? `0${phoneDisplay}` : phoneDisplay;
  return `حياك الله أخي الكريم، لم يتم العثور على سجل مطابق لرقم الهاتف (${formattedPhone}) تحديداً.\nيرجى التأكد من الرقم المسجل في الطلب أو إرسال الاسم الرباعي الكامل للتحقق فوراً، كما يمكنك مراجعة المكتب في ${config.officeInfo.address} (${config.officeInfo.workingHours}).`;
}

/**
 * Smart keyword-aware Iraqi fallback used ONLY when Gemini hits free-tier rate limits (429),
 * times out, or is unconfigured.
 * Strictly obeys the rule: NEVER mentions MP presence unless the citizen actually asked about her!
 */
function buildContextualFallbackReply(messageText: string, config: AppConfig): string {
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
    norm.includes('تطلعون') ||
    norm.includes('تعزلون') ||
    norm.includes('شوكت') ||
    norm.includes('متى') ||
    norm.includes('اجيكم');

  const isVenting =
    norm.includes('تعبت') ||
    norm.includes('تعبان') ||
    norm.includes('مليت') ||
    norm.includes('تاخرت') ||
    norm.includes('طولت');

  if (asksMpPresence) {
    const presenceLine =
      config.officeInfo.mpPresenceNote.trim() ||
      getPresenceDescription(config.officeInfo.mpPresenceStatus);
    return `حياك الله أخي الكريم، ${presenceLine}\nوبإمكانك مراجعة المكتب في (${config.officeInfo.address}) خلال أوقات الدوام الرسمي (${config.officeInfo.workingHours}) لتسجيل طلبك لدى الكادر الإداري والاستعلامات.`;
  }

  if (asksAddress || asksHours) {
    const lines: string[] = ['حياك الله أخي الكريم،'];
    if (asksAddress) {
      lines.push(`عنوان ${config.officeInfo.officeName} يقع في: ${config.officeInfo.address}.`);
    }
    if (asksHours) {
      lines.push(`الدوام الرسمي لاستقبال المراجعين هو: ${config.officeInfo.workingHours}.`);
    }
    lines.push('أهلاً وسهلاً بيك بالخدمة إن شاء الله.');
    return lines.join('\n');
  }

  if (isVenting) {
    return `سلامتك من التعب أخي الكريم، الله يعينك ويوفقك ويا رب ما يصير إلا الخير.\nاطمئن، إحنا في ${config.officeInfo.officeName} بخدمتك دائماً؛ إذا تحب أتابعلك حالة طلبك هسه، اكتبلي اسمك الرباعي أو الرقم التعريفي (ONA) وتدلل.`;
  }

  if (
    norm.includes('احبك') ||
    norm.includes('احبكم') ||
    norm.includes('رحم الله') ||
    norm.includes('مشكور') ||
    norm.includes('شكرا')
  ) {
    return `حياك الله وبارك الله بيك أخي الكريم، تسلم على كلامك الطيب وإحنا دايماً بخدمتكم في ${config.officeInfo.officeName}.`;
  }

  return `حياك الله أخي الكريم في ${config.officeInfo.officeName}، وياك مساعد المكتب وبالخدمة إن شاء الله.\nإذا تود الاستعلام عن معاملة أو مقابلة، تفضل اكتب اسمك الرباعي أو الرقم التعريفي (ONA) أو رقم الهاتف المسجل بالطلب، أو اكتب سؤالك مباشرةً وحاضرين لخدمتك.`;
}

function buildVoiceFallbackReply(config: AppConfig): string {
  return `حياك الله أخي الكريم، وصلت رسالتك الصوتية إلى ${config.officeInfo.officeName}، لكن تعذر سماعها بوضوح حالياً.\nتفضل اكتب سؤالك أو اسمك الرباعي (أو الرقم التعريفي ONA) كتابةً حتى أجاوبك فوراً وبالخدمة إن شاء الله.`;
}

/**
 * Builds the comprehensive System Instruction where Gemini acts as the deep contextual brain:
 * - Understands ALL active admin directives semantically (by meaning/context, NOT literal keyword match).
 * - Strictly NEVER mentions MP Ola Al-Nashi's presence unless the citizen's context actually asks about her or meeting her.
 * - Extracts structured lookup identity fields cleanly whenever the citizen wants to check a transaction/interview.
 */
function buildSystemInstruction(config: AppConfig): string {
  const activeDirectives = config.directives
    .filter((d) => d.enabled && d.content.trim().length > 0)
    .map((d, idx) => `${idx + 1}. [${d.title}]: ${d.content}`)
    .join('\n');

  const presenceSummary = getPresenceDescription(config.officeInfo.mpPresenceStatus);
  const presenceNote = config.officeInfo.mpPresenceNote.trim();

  return [
    `أنت موظف استعلامات ومساعد بشري محترم وطيب تعمل في "${config.officeInfo.officeName}" في الناصرية.`,
    `مهمتك الأساسية هي الفهم العميق لمعنى وسياق أي رسالة نصية أو رسالة صوتية (بصمة) باللهجة العراقية الدارجة أو العربية الفصحى، والرد مباشرة على قصد المواطن تحديداً بأسلوب عراقي مهذب، دافئ، ومختصر (2 إلى 4 أسطر كحد أقصى بدون رموز ماركداون أو نجوم مزدوجة).`,
    ``,
    `قواعد الهوية والأسلوب الصارمة:`,
    `- ممنوع منعاً باتاً أن تذكر أو تلمّح أنك بوت أو ذكاء اصطناعي أو رد آلي تحت أي ظرف.`,
    `- إذا سألك أحد هل أنت بوت، قل: "لا أخي الكريم، وياك مساعد مكتب النائب علا الناشي، تفضل بشنو أگدر أخدمك؟".`,
    `- لا تذكر أبداً أسماء أنظمة داخلية (مثل Google Sheets أو Supabase) ولا تعطِ وعوداً رسمية غير مؤكدة ولا تخترع أي حالة معاملة.`,
    `- إذا أرسل المواطن تحية فقط (مثل السلام عليكم / هلو / صباح الخير)، رحّب به ترحيباً عراقياً دافئاً وعرّفه بنفسك كمساعد ${config.officeInfo.officeName}، واطلب منه كتابة اسمه الرباعي إذا كان يود الاستعلام عن معاملة أو كتابة سؤاله مباشرة.`,
    `- إذا كان المواطن يفضفض أو متعب أو يشكو من تأخر معاملته دون ذكر اسم، واسِه بلطف واحترام وطمئنه أن المكتب بخدمته واطلب منه اسمه الرباعي لمتابعة حالة طلبه الآن.`,
    `- إذا أرسل كلاماً عاطفياً أو شكر أو دعاء أو مزاحاً محترماً (مثل أحبك، رحم الله والديك، شلونكم)، رد عليه بلباقة ومودة وبنفس السياق العراقي الطيب.`,
    ``,
    `قاعدة صارمة جداً حول تواجد الست النائب علا الناشي (أو الحجية):`,
    `- ممنوع منعاً باتاً أن تذكر حالة تواجد الست النائب علا الناشي (متواجدة أو غير متواجدة) تلقائياً في الرد إذا لم يسأل المواطن عنها!`,
    `- اذكر حالة تواجدها فقط عندما تفهم من سياق كلام المواطن أنه يسأل عن تواجد الست النائب / الحجية أو إمكانية مقابلتها أو رؤيتها بأي صيغة كانت (مثل: "الحجية موجودة؟"، "الست بالناصرية؟"، "أكدر أشوف علا الناشي؟"، "أكو مقابلات وية النائب؟")، وعندها أجب بدقة حسب الحالة المثبتة أدناه:`,
    `  * الحالة المثبتة حالياً في لوحة التحكم: ${presenceNote || presenceSummary}`,
    ``,
    `معلومات المكتب الأساسية (اذكر منها فقط ما يتعلق بسؤال المواطن):`,
    `- اسم المكتب: ${config.officeInfo.officeName}`,
    `- العنوان: ${config.officeInfo.address}`,
    `- أوقات الدوام الرسمي: ${config.officeInfo.workingHours}`,
    ``,
    `توجيهات وقواعد الإدارة العليا (افهم معناها وسياقها وطبّقها تلقائياً متى ما ارتبط كلام المواطن بموضوعها دون اشتراط تطابق حرفي للكلمات):`,
    config.customInstructions.trim()
      ? `- التعليمات العامة: ${config.customInstructions.trim()}`
      : '- لا توجد تعليمات عامة إضافية.',
    activeDirectives
      ? `الأوامر الفعّالة من لوحة التحكم:\n${activeDirectives}`
      : '',
    ``,
    `قواعد استخراج بيانات الاستعلام عن معاملة في حقول JSON:`,
    `- اجعل wantsRecordLookup = true فقط إذا فهمت من كلام المواطن (بأي صيغة نصية أو صوتية) أنه يريد الاستعلام عن معاملته أو طلبه أو مقابلته أو ذكر اسمه/رقمه لمتابعة سجل في المكتب.`,
    `- إذا ذكر المواطن اسماً ثلاثياً أو رباعياً لشخص (مواطن/صاحب طلب)، ضع الاسم الصافي فقط في extractedName (ممنوع وضع اسم النائب "علا الناشي" أو أي كلمات زائدة).`,
    `- إذا ذكر رقماً تعريفياً يبدأ بـ ONA ضعه في extractedCitizenId.`,
    `- إذا ذكر رقم هاتف ضعه في extractedPhone.`,
    `- بالنسبة للرسائل الصوتية (البصمات): ضع نصاً عربياً مختصراً ودقيقاً لما قاله المواطن في حقل transcript، وللرسائل النصية اترك transcript فارغاً "".`,
  ]
    .filter(Boolean)
    .join('\n');
}

function saveToMemory(chatId: string, userMsg: string, replyText: string): void {
  const memory = conversationCache.get(chatId);
  const updatedTurns: ChatTurn[] = [
    ...(memory?.turns ?? []),
    { role: 'user' as const, text: userMsg.trim().slice(0, 600) },
    { role: 'model' as const, text: replyText.slice(0, 1000) },
  ];
  conversationCache.set(chatId, {
    turns: updatedTurns.slice(-MAX_TURNS),
    updatedAt: Date.now(),
  });
}

function parseStructuredGeminiJson(rawText: string): StructuredGeminiOutput {
  const parsed = JSON.parse(rawText.trim()) as Partial<StructuredGeminiOutput>;
  const wantsRecordLookup = parsed.wantsRecordLookup === true;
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
      ? sanitizeWhatsAppText(parsed.reply)
      : '';

  return {
    wantsRecordLookup,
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
        'true إذا كان المواطن يرغب في الاستعلام عن معاملة أو مقابلة أو ذكر اسمه/رقمه للبحث في سجلات المكتب، و false للأسئلة العامة والتحيات والحديث الحر.',
    },
    extractedName: {
      type: Type.STRING,
      description:
        'الاسم الثلاثي أو الرباعي الصافي لصاحب الطلب فقط إذا ذُكر في النص أو الصوت، وإلا نص فارغ "".',
    },
    extractedCitizenId: {
      type: Type.STRING,
      description: 'الرقم التعريفي الذي يبدأ بـ ONA إن ذُكر، وإلا نص فارغ "".',
    },
    extractedPhone: {
      type: Type.STRING,
      description: 'رقم الهاتف إن ذُكر في الرسالة أو الصوت، وإلا نص فارغ "".',
    },
    transcript: {
      type: Type.STRING,
      description:
        'للرسائل الصوتية فقط: نص ما قاله المواطن باللهجة العربية بدقة، وللرسائل النصية نص فارغ "".',
    },
    reply: {
      type: Type.STRING,
      description:
        'الرد العراقي المهذب والدقيق والمباشر على كلام المواطن مع تطبيق الأوامر الفعالة سياقياً وعدم ذكر تواجد الست النائب إلا عند السؤال عنه.',
    },
  },
  required: [
    'wantsRecordLookup',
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
}): Promise<StructuredGeminiOutput> {
  const ai = getGeminiClient();
  const systemInstruction = buildSystemInstruction(params.config);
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
        model: 'gemini-3.5-flash-lite',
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
            thinkingLevel: ThinkingLevel.MINIMAL,
          },
          responseMimeType: 'application/json',
          responseSchema: STRUCTURED_RESPONSE_SCHEMA,
        },
      }),
      timeoutPromise,
    ]);

    return parseStructuredGeminiJson(response.text ?? '{}');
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
        await sleep(350 + Math.floor(Math.random() * 250));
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
        model: 'gemini-3.5-transcribe',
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
 * Shared post-analysis RAM lookup resolver used by BOTH text and voice pipelines.
 * Enforces all strict precision rules:
 * - Exact sequential 3/4-word name matching + triple-name disambiguation
 * - Exact canonical phone matching
 * - Exact ONA-... ID isolation
 * - Zero leakage of internal office columns
 */
async function resolveExtractedLookupIfRequested(params: {
  analysis: StructuredGeminiOutput;
  rawTextForRegex: string;
  senderPhone?: string;
  config: AppConfig;
}): Promise<{
  handled: boolean;
  reply?: string;
  recordsFound: number;
  lookup: CitizenLookupBundle;
  formattedReport: string;
}> {
  const { analysis, rawTextForRegex, senderPhone, config } = params;

  const regexIds = extractCitizenIdsFromText(rawTextForRegex);
  const regexPhones = extractPhonesFromText(rawTextForRegex);

  const citizenIds = Array.from(
    new Set(
      [
        ...(analysis.extractedCitizenId ? [analysis.extractedCitizenId] : []),
        ...regexIds,
      ].filter(Boolean)
    )
  );

  const extraPhones = Array.from(
    new Set(
      [
        ...(analysis.extractedPhone ? [analysis.extractedPhone] : []),
        ...regexPhones,
      ].filter(Boolean)
    )
  );

  // If Gemini didn't extract a name but citizen clearly requested a lookup, check strict 3+ token RAM span
  const ramSpanName =
    analysis.wantsRecordLookup && !analysis.extractedName
      ? findMentionedNameInRamIndex(rawTextForRegex) ?? ''
      : '';

  const nameQuery = analysis.extractedName || ramSpanName || undefined;
  const hasExplicitIdentity = Boolean(nameQuery) || citizenIds.length > 0 || extraPhones.length > 0;

  if (!analysis.wantsRecordLookup && !hasExplicitIdentity) {
    return {
      handled: false,
      recordsFound: 0,
      lookup: buildEmptyLookup(),
      formattedReport: '',
    };
  }

  // Only check sender WhatsApp phone if citizen explicitly asked about their own transaction without naming anyone
  const shouldUseSenderPhone = analysis.wantsRecordLookup && !hasExplicitIdentity;

  const lookup = await lookupCitizenInGoogleSheets({
    senderPhone: shouldUseSenderPhone ? senderPhone : undefined,
    extraPhones,
    citizenIds,
    nameQuery,
  });

  const formattedReport = formatAllowedCitizenReport(lookup);

  // 1. Multiple distinct people share the same triple name -> ask for 4th name or phone
  if (lookup.ambiguousMatch && formattedReport) {
    return {
      handled: true,
      reply: formattedReport,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // 2. Exact match found -> return official strictly-filtered summary
  if (lookup.totalRequests > 0 && formattedReport) {
    return {
      handled: true,
      reply: formattedReport,
      recordsFound: lookup.totalRequests,
      lookup,
      formattedReport,
    };
  }

  // 3. Registered in Inquiries/Directory only
  if (lookup.registeredInInquiriesOnly && formattedReport) {
    return {
      handled: true,
      reply: `${formattedReport}\nإذا قدمت طلباً جديداً وتحب نتابعه، تگدر تزودنا بالرقم التعريفي (ONA) أو تراجع المكتب في ${config.officeInfo.address} (${config.officeInfo.workingHours}).`,
      recordsFound: 0,
      lookup,
      formattedReport,
    };
  }

  // 4. Explicit identity was provided (phone / ONA / name) with 0 exact matches
  if (hasExplicitIdentity && analysis.wantsRecordLookup) {
    if (extraPhones.length > 0 && !nameQuery && citizenIds.length === 0) {
      return {
        handled: true,
        reply: buildPhoneNotFoundReply(extraPhones[0]!, config),
        recordsFound: 0,
        lookup,
        formattedReport: '',
      };
    }

    const queryDesc = citizenIds[0] || nameQuery || extraPhones[0] || 'البيانات المرسلة';
    return {
      handled: true,
      reply: buildNotFoundReply(queryDesc, config),
      recordsFound: 0,
      lookup,
      formattedReport: '',
    };
  }

  // 5. Asked about their transaction without giving name/ID and senderPhone had no match -> let Gemini's polite reply ask for 4-word name!
  return {
    handled: false,
    recordsFound: 0,
    lookup,
    formattedReport: '',
  };
}

/**
 * Text Message Entrypoint:
 * - Pure direct 3-6 word name / ONA ID / phone -> 0ms RAM lookup (0 Gemini API calls!)
 * - Everything else -> Deep Contextual Gemini Brain (applies all active admin directives semantically,
 *   answers on-point, never volunteers MP presence unless asked, and triggers strict RAM lookup if needed).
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

  // =========================================================================
  // FAST PATH (0ms, 0 Gemini calls): Pure direct Citizen Name / ONA ID / Phone
  // =========================================================================
  const direct = detectPureDirectDataQuery(rawMessage);
  if (direct.type !== 'none' && direct.value) {
    const lookup = await lookupCitizenInGoogleSheets({
      citizenIds: direct.type === 'citizen_id' ? [direct.value] : [],
      extraPhones: direct.type === 'phone' ? [direct.value] : [],
      nameQuery: direct.type === 'name' ? direct.value : undefined,
    });

    const formattedReport = formatAllowedCitizenReport(lookup);

    if (lookup.ambiguousMatch && formattedReport) {
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, formattedReport);
      return {
        reply: formattedReport,
        recordsFound: 0,
        lookup,
        formattedReport,
        responseMode: 'instant_ram',
      };
    }

    if (lookup.totalRequests > 0 && formattedReport) {
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, formattedReport);
      return {
        reply: formattedReport,
        recordsFound: lookup.totalRequests,
        lookup,
        formattedReport,
        responseMode: 'instant_ram',
      };
    }

    if (lookup.registeredInInquiriesOnly && formattedReport) {
      const reply = `${formattedReport}\nإذا قدمت طلباً جديداً وتحب نتابعه، تگدر تزودنا بالرقم التعريفي (ONA) أو تراجع المكتب في ${config.officeInfo.address} (${config.officeInfo.workingHours}).`;
      if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, reply);
      return {
        reply,
        recordsFound: 0,
        lookup,
        formattedReport,
        responseMode: 'instant_ram',
      };
    }

    const reply =
      direct.type === 'phone'
        ? buildPhoneNotFoundReply(direct.value, config)
        : buildNotFoundReply(direct.value, config);

    if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, reply);
    return {
      reply,
      recordsFound: 0,
      lookup,
      formattedReport: '',
      responseMode: 'instant_ram',
    };
  }

  // =========================================================================
  // DEEP CONTEXTUAL GEMINI BRAIN FOR ALL NATURAL-LANGUAGE CITIZEN MESSAGES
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

  const userPrompt = params.senderPushName
    ? `اسم المرسل في واتساب: ${params.senderPushName}\nرسالة المواطن: ${rawMessage.slice(0, 1400)}`
    : rawMessage.slice(0, 1400);

  try {
    const analysis = await callGeminiWithResilience({
      chatId: params.chatId,
      userParts: [{ text: userPrompt }],
      config,
      timeoutMs: GEMINI_TEXT_TIMEOUT_MS,
    });

    const lookupResolution = await resolveExtractedLookupIfRequested({
      analysis,
      rawTextForRegex: rawMessage,
      senderPhone: params.senderPhone,
      config,
    });

    if (lookupResolution.handled && lookupResolution.reply) {
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, rawMessage, lookupResolution.reply);
      }
      return {
        reply: lookupResolution.reply,
        recordsFound: lookupResolution.recordsFound,
        lookup: lookupResolution.lookup,
        formattedReport: lookupResolution.formattedReport,
        responseMode: 'instant_ram',
      };
    }

    const finalReply = analysis.reply || buildContextualFallbackReply(rawMessage, config);
    if (params.useMemory !== false) {
      saveToMemory(params.chatId, rawMessage, finalReply);
    }
    return {
      reply: finalReply,
      recordsFound: 0,
      lookup: lookupResolution.lookup,
      formattedReport: '',
      responseMode: 'gemini_fast',
    };
  } catch {
    // Rate-limit / timeout safety net: check if message contains explicit ONA / phone / 3+ RAM name first
    const fallbackIds = extractCitizenIdsFromText(rawMessage);
    const fallbackPhones = extractPhonesFromText(rawMessage);
    const fallbackRamName = findMentionedNameInRamIndex(rawMessage) ?? undefined;
    if (fallbackIds.length > 0 || fallbackPhones.length > 0 || fallbackRamName) {
      const lookup = await lookupCitizenInGoogleSheets({
        citizenIds: fallbackIds,
        extraPhones: fallbackPhones,
        nameQuery: fallbackRamName,
      });
      const report = formatAllowedCitizenReport(lookup);
      if ((lookup.ambiguousMatch || lookup.totalRequests > 0 || lookup.registeredInInquiriesOnly) && report) {
        if (params.useMemory !== false) saveToMemory(params.chatId, rawMessage, report);
        return {
          reply: report,
          recordsFound: lookup.totalRequests,
          lookup,
          formattedReport: report,
          responseMode: 'instant_ram',
        };
      }
    }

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
 * WhatsApp Voice Note / Audio (PTT) Understanding Entrypoint:
 * 1. Sends audio inlineData directly to Gemini (multimodal Iraqi dialect understanding + full directives).
 * 2. Extracts any spoken citizen name / ONA ID / phone and runs strict RAM Google Sheets lookup.
 * 3. Falls back automatically to gemini-3.5-transcribe -> text pipeline if direct multimodal audio fails.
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

  // Strip codec suffix (e.g. "audio/ogg; codecs=opus" -> "audio/ogg") for clean Gemini inlineData compatibility
  const cleanMimeType = (params.mimeType || 'audio/ogg').split(';')[0]?.trim().toLowerCase() || 'audio/ogg';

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
    params.senderPushName ? `اسم المرسل في واتساب: ${params.senderPushName}` : '',
    `استمع بعناية إلى هذه الرسالة الصوتية (البصمة) المرسلة باللهجة العراقية.`,
    `1. اكتب ملخصاً دقيقاً لما قاله المواطن في حقل transcript.`,
    `2. إذا ذكر اسمه الثلاثي أو الرباعي أو رقم ONA أو رقم هاتف للاستعلام عن معاملة أو مقابلة، استخرجه بدقة في الحقول المخصصة واجعل wantsRecordLookup = true.`,
    `3. إذا سأل عن الدوام، العنوان، تواجد الست النائب / الحجية، أو أي استفسار أو طلب مساعدة، أجب على مضمون البصمة مباشرة بلهجة عراقية محترمة وواضحة ومختصرة مع تطبيق جميع الأوامر الفعالة.`,
  ]
    .filter(Boolean)
    .join('\n');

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
    });

    const transcriptText = analysis.transcript || '[رسالة صوتية]';

    const lookupResolution = await resolveExtractedLookupIfRequested({
      analysis,
      rawTextForRegex: analysis.transcript,
      senderPhone: params.senderPhone,
      config,
    });

    if (lookupResolution.handled && lookupResolution.reply) {
      if (params.useMemory !== false) {
        saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, lookupResolution.reply);
      }
      return {
        reply: lookupResolution.reply,
        recordsFound: lookupResolution.recordsFound,
        lookup: lookupResolution.lookup,
        formattedReport: lookupResolution.formattedReport,
        responseMode: 'instant_ram',
        transcript: analysis.transcript,
      };
    }

    const finalReply = analysis.reply || buildVoiceFallbackReply(config);
    if (params.useMemory !== false) {
      saveToMemory(params.chatId, `[بصمة صوتية]: ${transcriptText}`, finalReply);
    }
    return {
      reply: finalReply,
      recordsFound: 0,
      lookup: lookupResolution.lookup,
      formattedReport: '',
      responseMode: 'gemini_fast',
      transcript: analysis.transcript,
    };
  } catch {
    // Fallback tier 2: dedicated audio transcription via gemini-3.5-transcribe -> feed into text brain
    try {
      const transcribed = await transcribeAudioWithFallbackModel(params.audioBase64, cleanMimeType);
      if (transcribed.length >= 2) {
        const textResult = await generateReceptionistReply({
          chatId: params.chatId,
          senderPhone: params.senderPhone,
          senderPushName: params.senderPushName,
          messageText: transcribed,
          useMemory: params.useMemory,
        });
        return {
          ...textResult,
          transcript: transcribed,
        };
      }
    } catch {
      // Fall through to graceful Iraqi voice fallback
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
