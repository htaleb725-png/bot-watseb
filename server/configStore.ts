import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  DigitalCardFieldConfig,
  DigitalCardFieldKey,
  DigitalCardSettings,
  DigitalCardTheme,
  ExtraSheetConfig,
  GoogleSheetsConfig,
  MpPresenceStatus,
  PersistedServerState,
  TrainingDirective,
} from './types.ts';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data');
export const DEFAULT_GOOGLE_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1deoTjgvDflnJBh4B4EGuHN2h_1UiD1VEhssiSS7pDfM/edit?usp=drivesdk';

export function getDataDir(): string {
  const configured = process.env.DATA_DIR?.trim();
  const dir = configured ? path.resolve(configured) : DEFAULT_DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getAuthDir(): string {
  const authDir = path.join(getDataDir(), 'baileys_auth');
  fs.mkdirSync(authDir, { recursive: true });
  return authDir;
}

function getConfigFilePath(): string {
  return path.join(getDataDir(), 'config.json');
}

const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

const VALID_CARD_THEMES: DigitalCardTheme[] = ['classic', 'modern', 'compact'];

const DEFAULT_CARD_FIELDS: DigitalCardFieldConfig[] = [
  { key: 'citizenName', label: 'الاسم الكامل', visible: true },
  { key: 'requestType', label: 'نوع الطلب / المعاملة', visible: true },
  { key: 'ministry', label: 'الوزارة / الجهة', visible: true },
  { key: 'referenceNumber', label: 'رقم القيد / الصادر وتاريخه', visible: true },
  { key: 'status', label: 'الحالة الحالية', visible: true },
  { key: 'receiptStatus', label: 'حالة الاستلام', visible: true },
  { key: 'publicNote', label: 'ملاحظات عامة للمراجع', visible: false },
];

export const DEFAULT_WHATSAPP_CARD_TEMPLATE =
  'حياك الله أخي {name}، معاملتك ({type} – {ministry}) حالتها الحالية: {status}، وحالة الاستلام: {receipt_status}.';

export function createDefaultCardSettings(): DigitalCardSettings {
  return {
    theme: 'classic',
    primaryColor: '#064e3b',
    secondaryColor: '#b45309',
    headerTitle: 'مكتب النائب علا الناشي في الناصرية',
    headerSubtitle: 'مكتب النائب علا الناشي في الناصرية – متابعة طلبات المواطنين',
    closingMessage:
      'نؤكد لكم حرص مكتب النائب علا الناشي في الناصرية على متابعة معاملتكم بكل اهتمام وأمانة، ونسعد دائماً بخدمتكم واستقبالكم في مقر المكتب.',
    publicNoteText:
      'لأي استفسار إضافي بخصوص معاملتك، يسعدنا تواصلك معنا أو مراجعة مقر مكتب الناصرية خلال أوقات الدوام الرسمي.',
    showOfficeFooter: true,
    fields: DEFAULT_CARD_FIELDS.map((f) => ({ ...f })),
    whatsappTemplate: DEFAULT_WHATSAPP_CARD_TEMPLATE,
  };
}

function sanitizeCardSettings(raw: Partial<DigitalCardSettings> | undefined): DigitalCardSettings {
  const defaults = createDefaultCardSettings();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const theme: DigitalCardTheme =
    raw.theme && VALID_CARD_THEMES.includes(raw.theme) ? raw.theme : defaults.theme;

  const primaryColor =
    typeof raw.primaryColor === 'string' && HEX_COLOR_REGEX.test(raw.primaryColor.trim())
      ? raw.primaryColor.trim().toLowerCase()
      : defaults.primaryColor;

  const secondaryColor =
    typeof raw.secondaryColor === 'string' && HEX_COLOR_REGEX.test(raw.secondaryColor.trim())
      ? raw.secondaryColor.trim().toLowerCase()
      : defaults.secondaryColor;

  const allowedKeys = new Set<DigitalCardFieldKey>(DEFAULT_CARD_FIELDS.map((f) => f.key));
  const defaultByKey = new Map<DigitalCardFieldKey, DigitalCardFieldConfig>(
    DEFAULT_CARD_FIELDS.map((f) => [f.key, f])
  );

  const sanitizedFields: DigitalCardFieldConfig[] = [];
  const seenKeys = new Set<DigitalCardFieldKey>();

  if (Array.isArray(raw.fields)) {
    for (const item of raw.fields) {
      if (!item || typeof item !== 'object') continue;
      const key = item.key as DigitalCardFieldKey;
      if (!allowedKeys.has(key) || seenKeys.has(key)) continue;
      const fallback = defaultByKey.get(key)!;
      seenKeys.add(key);
      sanitizedFields.push({
        key,
        label:
          typeof item.label === 'string' && item.label.trim().length > 0
            ? item.label.trim().slice(0, 60)
            : fallback.label,
        visible: typeof item.visible === 'boolean' ? item.visible : fallback.visible,
      });
    }
  }

  for (const fallback of DEFAULT_CARD_FIELDS) {
    if (!seenKeys.has(fallback.key)) {
      sanitizedFields.push({ ...fallback });
    }
  }

  return {
    theme,
    primaryColor,
    secondaryColor,
    headerTitle:
      typeof raw.headerTitle === 'string' && raw.headerTitle.trim().length > 0
        ? raw.headerTitle.trim().slice(0, 120)
        : defaults.headerTitle,
    headerSubtitle:
      typeof raw.headerSubtitle === 'string' && raw.headerSubtitle.trim().length > 0
        ? raw.headerSubtitle.trim().slice(0, 180)
        : defaults.headerSubtitle,
    closingMessage:
      typeof raw.closingMessage === 'string' && raw.closingMessage.trim().length > 0
        ? raw.closingMessage.trim().slice(0, 500)
        : defaults.closingMessage,
    publicNoteText:
      typeof raw.publicNoteText === 'string'
        ? raw.publicNoteText.trim().slice(0, 300)
        : defaults.publicNoteText,
    showOfficeFooter:
      typeof raw.showOfficeFooter === 'boolean' ? raw.showOfficeFooter : defaults.showOfficeFooter,
    fields: sanitizedFields,
    whatsappTemplate:
      typeof raw.whatsappTemplate === 'string' && raw.whatsappTemplate.trim().length > 0
        ? raw.whatsappTemplate
            .replace(/^.*البطاقة الرقمية التفاعلية لطلبك.*$/gm, '')
            .replace(/\{card_url\}/g, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim()
            .slice(0, 1400) || defaults.whatsappTemplate
        : defaults.whatsappTemplate,
  };
}

export function createDefaultConfig(): AppConfig {
  const now = new Date().toISOString();
  return {
    botEnabled: true,
    liveTestMode: true,
    voiceRepliesEnabled: true,
    manualPauseSeconds: 30,
    officeInfo: {
      officeName: 'مكتب النائب علا الناشي في الناصرية',
      address: 'الناصرية – حي الشموخ، مقابل مجمع تينا السكني',
      workingHours: 'يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً',
      mpPresenceStatus: 'absent',
      mpPresenceNote:
        'الست النائب علا الناشي غير متواجدة في مكتب الناصرية حالياً، والمكتب مفتوح لاستقبال معاملات واستفسارات المواطنين يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً.',
    },
    customInstructions:
      'المساعد الذكي وموظف الاستعلامات الأول في مكتب النائب علا الناشي في ذي قار (الناصرية – حي الشموخ، مقابل مجمع تينا السكني، 8 صباحاً - 12 ظهراً): يفهم السياق الكامل واللهجة العراقية والرسائل الصوتية، ولا يبحث في السجل على التحيات والمجاملات أو الأسئلة العامة والإدارية. يوجّه استفسارات الرعاية الاجتماعية والمعين المتفرغ مباشرةً لمراجعة المكتب، ويسأل عند الاسم المجرد (طلب/معاملة رسمية لو رعاية ومعين؟)، ويمنع تماماً كشف أي قائمة أسماء متشابهة حفاظاً على الخصوصية (يطلب الاسم الرباعي ونوع المعاملة والجهة أو رقم الهاتف للتأكد 100%)، ويجيب بذكاء ووضوح عن الأسئلة العامة والإدارية والخدمية دون استلام شكاوى أو فتح ملفات جديدة عبر الواتساب.',
    directives: [
      {
        id: 'dir-remote-first-default',
        title: 'المساعد الذكي والخصوصية التامة للأسماء المتشابهة',
        content:
          'لا تبحث في السجل على التحيات أو المجاملات أو الأسئلة العامة؛ وعند وجود أسماء متشابهة يُمنع منعاً باتاً عرض قائمة الأسماء أو كشف بيانات أي شخص آخر، بل يُطلب الاسم الرباعي ونوع المعاملة والجهة (أو رقم الهاتف) للتحقق 100% أولاً.',
        enabled: true,
        updatedAt: now,
      },
      {
        id: 'dir-presence-default',
        title: 'تواجد الست النائب علا الناشي',
        content:
          'لا تذكر حالة تواجد الست النائب علا الناشي إلا إذا سأل المواطن عنها صراحةً، وعندها اعتمد على حالة التواجد المحددة في الإعدادات ولا تعطِ موعداً شخصياً مؤكداً بدون توجيه مباشر من المكتب.',
        enabled: true,
        updatedAt: now,
      },
      {
        id: 'dir-hours-default',
        title: 'الدوام والعنوان الرسمي لمكتب الناصرية',
        content:
          'مقر مكتب النائب علا الناشي في الناصرية: الناصرية – حي الشموخ، مقابل مجمع تينا السكني، يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً (يُذكر عند السؤال عنه أو للرعاية والمعين أو عند عدم وجود سجل).',
        enabled: true,
        updatedAt: now,
      },
      {
        id: 'dir-other-offices-default',
        title: 'طلبات سوق الشيوخ والمكاتب الأخرى',
        content:
          'هذا الحساب خاص بمكتب النائب علا الناشي في الناصرية فقط. إذا ذكر المواطن أن معاملته أو طلبه في مكتب سوق الشيوخ أو أي مكتب آخر، يُوضَّح له ذلك بلطف ويُوجَّه لمتابعة طلبه مع المكتب المعني دون البحث في سجلات مكتب الناصرية.',
        enabled: true,
        updatedAt: now,
      },
      {
        id: 'dir-welfare-default',
        title: 'الرعاية الاجتماعية والمعين المتفرغ',
        content:
          'معاملات الرعاية الاجتماعية والمعين المتفرغ غير مسجلة وغير متوفرة حالياً في النظام الإلكتروني. عند السؤال عنها أو عند اختيارها بعد كتابة الاسم، يُبلَّغ المواطن فوراً بذلك ويُطلب منه مراجعة المكتب مباشرة في حي الشموخ مقابل مجمع تينا السكني من الساعة 8 صباحاً وحتى 12 ظهراً.',
        enabled: true,
        updatedAt: now,
      },
    ],
    googleSheets: {
      spreadsheetUrl: DEFAULT_GOOGLE_SHEET_URL,
      transactionsSheet: 'قسم_الإدارة_والمعاملات',
      interviewsSheet: 'قسم_مقابلات_النائب',
      inquiriesSheet: 'قسم_الاستعلامات_والمراجعين',
      organizationSheet: 'قسم_التنظيم_والجماهير',
      extraSheets: [],
    },
    cardSettings: createDefaultCardSettings(),
    updatedAt: now,
  };
}

let cachedState: PersistedServerState | null = null;

function sanitizeExtraSheets(raw: unknown): ExtraSheetConfig[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is ExtraSheetConfig =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ExtraSheetConfig).id === 'string' &&
        typeof (item as ExtraSheetConfig).sheetName === 'string'
    )
    .slice(0, 15)
    .map((item) => ({
      id: item.id.slice(0, 64),
      sheetName: item.sheetName.trim().slice(0, 120),
      sectionLabel: (item.sectionLabel || item.sheetName).trim().slice(0, 120),
      enabled: Boolean(item.enabled),
      nameColumn: (item.nameColumn || 'الاسم الكامل').trim().slice(0, 100),
      citizenIdColumn: (item.citizenIdColumn || 'الرقم التعريفي للمواطن').trim().slice(0, 100),
      phoneColumn: (item.phoneColumn || 'رقم الهاتف').trim().slice(0, 100),
      displayColumns: Array.isArray(item.displayColumns)
        ? item.displayColumns
            .filter(
              (c) =>
                Boolean(c) &&
                typeof c.header === 'string' &&
                c.header.trim().length > 0
            )
            .slice(0, 10)
            .map((c) => ({
              header: c.header.trim().slice(0, 100),
              label: (c.label || c.header).trim().slice(0, 100),
            }))
        : [],
    }));
}

function mergeWithDefaults(raw: Partial<PersistedServerState> | null): PersistedServerState {
  const defaults = createDefaultConfig();
  const rawConfig = raw?.config;

  const validPresence: MpPresenceStatus[] = ['present', 'absent', 'baghdad', 'delegated'];
  const mpPresenceStatus: MpPresenceStatus =
    rawConfig?.officeInfo?.mpPresenceStatus &&
    validPresence.includes(rawConfig.officeInfo.mpPresenceStatus)
      ? rawConfig.officeInfo.mpPresenceStatus
      : defaults.officeInfo.mpPresenceStatus;

  const rawSheets = rawConfig?.googleSheets;

  const config: AppConfig = {
    botEnabled:
      typeof rawConfig?.botEnabled === 'boolean' ? rawConfig.botEnabled : defaults.botEnabled,
    liveTestMode:
      typeof rawConfig?.liveTestMode === 'boolean'
        ? rawConfig.liveTestMode
        : defaults.liveTestMode,
    voiceRepliesEnabled:
      typeof rawConfig?.voiceRepliesEnabled === 'boolean'
        ? rawConfig.voiceRepliesEnabled
        : defaults.voiceRepliesEnabled,
    manualPauseSeconds:
      typeof rawConfig?.manualPauseSeconds === 'number' &&
      rawConfig.manualPauseSeconds >= 5 &&
      rawConfig.manualPauseSeconds <= 3600
        ? Math.round(rawConfig.manualPauseSeconds)
        : 30,
    officeInfo: {
      officeName: rawConfig?.officeInfo?.officeName?.trim() || defaults.officeInfo.officeName,
      address: rawConfig?.officeInfo?.address?.trim() || defaults.officeInfo.address,
      workingHours: rawConfig?.officeInfo?.workingHours?.trim() || defaults.officeInfo.workingHours,
      mpPresenceStatus,
      mpPresenceNote:
        typeof rawConfig?.officeInfo?.mpPresenceNote === 'string'
          ? rawConfig.officeInfo.mpPresenceNote.trim()
          : defaults.officeInfo.mpPresenceNote,
    },
    customInstructions:
      typeof rawConfig?.customInstructions === 'string'
        ? rawConfig.customInstructions
        : defaults.customInstructions,
    directives: Array.isArray(rawConfig?.directives)
      ? rawConfig.directives
          .filter(
            (d): d is TrainingDirective =>
              Boolean(d) &&
              typeof d.id === 'string' &&
              typeof d.title === 'string' &&
              typeof d.content === 'string'
          )
          .slice(0, 50)
          .map((d) => {
            if (
              d.id === 'dir-welfare-default' &&
              d.content.includes('شرح المستمسكات المطلوبة بالتفصيل')
            ) {
              const latest = defaults.directives.find((x) => x.id === 'dir-welfare-default')!;
              return { ...latest, enabled: Boolean(d.enabled) };
            }
            if (
              d.id === 'dir-remote-first-default' &&
              (d.content.includes('البحث الفوري بالاسم') ||
                d.content.includes('الردود قصيرة ومباشرة باللهجة العراقية'))
            ) {
              const latest = defaults.directives.find((x) => x.id === 'dir-remote-first-default')!;
              return { ...latest, enabled: Boolean(d.enabled) };
            }
            return {
              id: d.id,
              title: d.title.trim().slice(0, 140),
              content: d.content.trim().slice(0, 1200),
              enabled: Boolean(d.enabled),
              updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : new Date().toISOString(),
            };
          })
      : defaults.directives,
    googleSheets: {
      spreadsheetUrl:
        rawSheets?.spreadsheetUrl?.trim() || defaults.googleSheets.spreadsheetUrl,
      transactionsSheet:
        rawSheets?.transactionsSheet?.trim() || defaults.googleSheets.transactionsSheet,
      interviewsSheet:
        rawSheets?.interviewsSheet?.trim() || defaults.googleSheets.interviewsSheet,
      inquiriesSheet:
        rawSheets?.inquiriesSheet?.trim() || defaults.googleSheets.inquiriesSheet,
      organizationSheet:
        rawSheets?.organizationSheet?.trim() || defaults.googleSheets.organizationSheet,
      extraSheets: sanitizeExtraSheets(rawSheets?.extraSheets),
    },
    cardSettings: sanitizeCardSettings(rawConfig?.cardSettings),
    updatedAt: typeof rawConfig?.updatedAt === 'string' ? rawConfig.updatedAt : defaults.updatedAt,
  };

  return {
    config,
    auth: {
      claimedPasswordSalt: raw?.auth?.claimedPasswordSalt,
      claimedPasswordHash: raw?.auth?.claimedPasswordHash,
      claimedAt: raw?.auth?.claimedAt,
      recoveryEmail: raw?.auth?.recoveryEmail,
    },
  };
}

function loadServerState(): PersistedServerState {
  if (cachedState) {
    return cachedState;
  }

  const filePath = getConfigFilePath();
  if (fs.existsSync(filePath)) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(content) as Partial<PersistedServerState>;
      cachedState = mergeWithDefaults(parsed);
      return cachedState;
    } catch {
      // Recover cleanly with defaults if the file is unreadable
    }
  }

  cachedState = mergeWithDefaults(null);
  persistServerState(cachedState);
  return cachedState;
}

function persistServerState(state: PersistedServerState): void {
  const filePath = getConfigFilePath();
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  cachedState = state;
}

export function getConfig(): AppConfig {
  return structuredClone(loadServerState().config);
}

const VALID_SHEET_ID_REGEX = /^[a-zA-Z0-9_-]{15,80}$/;

export function validateGoogleSheetsConfig(cfg: GoogleSheetsConfig): string | null {
  const url = cfg.spreadsheetUrl?.trim() ?? '';
  if (!url) {
    return 'يرجى إدخال رابط ملف Google Sheets.';
  }

  let validUrl = VALID_SHEET_ID_REGEX.test(url);
  if (!validUrl) {
    try {
      const parsed = new URL(url);
      validUrl =
        parsed.protocol === 'https:' &&
        parsed.hostname === 'docs.google.com' &&
        /^\/spreadsheets\/d\/[a-zA-Z0-9_-]{15,80}(?:\/|$)/.test(parsed.pathname);
    } catch {
      validUrl = false;
    }
  }

  if (!validUrl) {
    return 'الرابط يجب أن يكون رابط ملف Google Sheets صحيح من docs.google.com.';
  }

  if (!cfg.transactionsSheet?.trim()) {
    return 'يرجى إدخال اسم ورقة الإدارة والمعاملات.';
  }
  if (!cfg.interviewsSheet?.trim()) {
    return 'يرجى إدخال اسم ورقة مقابلات النائب.';
  }
  if (!cfg.inquiriesSheet?.trim()) {
    return 'يرجى إدخال اسم ورقة الاستعلامات والمراجعين.';
  }

  return null;
}

export function updateConfig(patch: Partial<AppConfig>): AppConfig {
  const state = loadServerState();
  const nextConfig: AppConfig = {
    ...state.config,
    ...patch,
    officeInfo: {
      ...state.config.officeInfo,
      ...(patch.officeInfo ?? {}),
    },
    googleSheets: {
      ...state.config.googleSheets,
      ...(patch.googleSheets ?? {}),
      extraSheets: patch.googleSheets?.extraSheets ?? state.config.googleSheets.extraSheets,
    },
    cardSettings: patch.cardSettings
      ? {
          ...state.config.cardSettings,
          ...patch.cardSettings,
          fields: patch.cardSettings.fields ?? state.config.cardSettings.fields,
        }
      : state.config.cardSettings,
    directives: patch.directives ?? state.config.directives,
    updatedAt: new Date().toISOString(),
  };

  const merged = mergeWithDefaults({
    config: nextConfig,
    auth: state.auth,
  });

  persistServerState(merged);
  return structuredClone(merged.config);
}

// --- Server-Side Admin Authentication & Signed Bearer Sessions ---

const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export function isEnvAdminPasswordSet(): boolean {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length > 0);
}

export function needsFirstRunAdminSetup(): boolean {
  if (isEnvAdminPasswordSet()) {
    return false;
  }
  const state = loadServerState();
  return !(state.auth.claimedPasswordSalt && state.auth.claimedPasswordHash);
}

function hashPasswordScrypt(password: string, salt: string): Buffer {
  return crypto.scryptSync(password, salt, 64);
}

const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export function isValidEmail(email: string): boolean {
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (/[\r\n<>,'";\s]/.test(trimmed)) return false;
  return EMAIL_REGEX.test(trimmed);
}

export function getRecoveryEmail(): string | null {
  const state = loadServerState();
  const saved = state.auth.recoveryEmail?.trim().toLowerCase();
  if (saved && isValidEmail(saved)) {
    return saved;
  }
  const envGmail = process.env.GMAIL_USER?.trim().toLowerCase();
  if (envGmail && isValidEmail(envGmail)) {
    return envGmail;
  }
  return null;
}

export function getMaskedRecoveryEmail(): string | null {
  const email = getRecoveryEmail();
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!local || !domain) return null;
  const visible = local.length <= 2 ? local[0] ?? '*' : `${local.slice(0, 2)}***${local.slice(-1)}`;
  return `${visible}@${domain}`;
}

export function updateRecoveryEmail(email: string): { ok: boolean; email?: string; error?: string } {
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!isValidEmail(normalized)) {
    return { ok: false, error: 'يرجى إدخال بريد إلكتروني صحيح (مثال: name@gmail.com).' };
  }
  const state = loadServerState();
  persistServerState({
    config: state.config,
    auth: {
      ...state.auth,
      recoveryEmail: normalized,
    },
  });
  return { ok: true, email: normalized };
}

export function claimFirstRunAdminPassword(
  password: string,
  recoveryEmail?: string
): { ok: boolean; error?: string } {
  if (isEnvAdminPasswordSet()) {
    return { ok: false, error: 'كلمة مرور الإدارة مفعّلة مسبقاً من متغيرات البيئة.' };
  }
  const state = loadServerState();
  if (state.auth.claimedPasswordSalt && state.auth.claimedPasswordHash) {
    return { ok: false, error: 'تم تعيين كلمة مرور الإدارة مسبقاً.' };
  }
  if (typeof password !== 'string' || password.trim().length < 6) {
    return { ok: false, error: 'يجب أن تتكون كلمة المرور من 6 أحرف على الأقل.' };
  }

  let normalizedEmail = state.auth.recoveryEmail;
  if (typeof recoveryEmail === 'string' && recoveryEmail.trim().length > 0) {
    if (!isValidEmail(recoveryEmail)) {
      return { ok: false, error: 'بريد Gmail للاسترداد غير صالح.' };
    }
    normalizedEmail = recoveryEmail.trim().toLowerCase();
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasswordScrypt(password, salt).toString('hex');

  persistServerState({
    config: state.config,
    auth: {
      ...state.auth,
      claimedPasswordSalt: salt,
      claimedPasswordHash: hash,
      claimedAt: new Date().toISOString(),
      recoveryEmail: normalizedEmail,
    },
  });

  return { ok: true };
}

export function changeAdminPassword(
  currentPassword: string,
  newPassword: string
): { ok: boolean; error?: string } {
  if (isEnvAdminPasswordSet()) {
    return {
      ok: false,
      error:
        'كلمة المرور حالياً مضبوطة عبر متغير البيئة ADMIN_PASSWORD على الخادم. يرجى تحديثها من إعدادات متغيرات البيئة.',
    };
  }
  if (!verifyAdminPassword(currentPassword)) {
    return { ok: false, error: 'كلمة المرور الحالية غير صحيحة.' };
  }
  if (typeof newPassword !== 'string' || newPassword.trim().length < 6) {
    return { ok: false, error: 'يجب أن تتكون كلمة المرور الجديدة من 6 أحرف على الأقل.' };
  }

  const state = loadServerState();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasswordScrypt(newPassword, salt).toString('hex');

  persistServerState({
    config: state.config,
    auth: {
      ...state.auth,
      claimedPasswordSalt: salt,
      claimedPasswordHash: hash,
      claimedAt: new Date().toISOString(),
    },
  });

  return { ok: true };
}

// --- Single-Use Password Recovery Code via Gmail ---

interface PendingResetChallenge {
  codeSalt: string;
  codeHash: string;
  email: string;
  expiresAt: number;
  failedAttempts: number;
}

let pendingReset: PendingResetChallenge | null = null;
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const MAX_RESET_VERIFY_ATTEMPTS = 5;

export function createPasswordResetChallenge(requestedEmail: string): {
  ok: boolean;
  code?: string;
  toEmail?: string;
  error?: string;
} {
  if (isEnvAdminPasswordSet()) {
    return {
      ok: false,
      error:
        'كلمة المرور مضبوطة عبر متغير البيئة ADMIN_PASSWORD على الخادم ولا يمكن استبدالها من المتصفح. يرجى تعديل ADMIN_PASSWORD في إعدادات الخادم.',
    };
  }

  const linkedEmail = getRecoveryEmail();
  if (!linkedEmail) {
    return {
      ok: false,
      error: 'لم يتم ربط بريد إلكتروني للاسترداد بعد. يرجى ربط بريدك من قسم الأمان.',
    };
  }

  const candidate = typeof requestedEmail === 'string' ? requestedEmail.trim().toLowerCase() : '';
  if (!isValidEmail(candidate)) {
    return { ok: false, error: 'يرجى إدخال بريد إلكتروني صحيح.' };
  }

  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(linkedEmail).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return {
      ok: false,
      error: 'البريد الإلكتروني المدخل لا يطابق البريد المرتبط بلوحة التحكم.',
    };
  }

  const code = crypto.randomInt(100000, 1000000).toString();
  const codeSalt = crypto.randomBytes(16).toString('hex');
  const codeHash = hashPasswordScrypt(code, codeSalt).toString('hex');

  pendingReset = {
    codeSalt,
    codeHash,
    email: linkedEmail,
    expiresAt: Date.now() + RESET_CODE_TTL_MS,
    failedAttempts: 0,
  };

  return { ok: true, code, toEmail: linkedEmail };
}

export function clearPendingResetChallenge(): void {
  pendingReset = null;
}

export function verifyResetCodeAndUpdatePassword(
  rawCode: string,
  newPassword: string
): { ok: boolean; error?: string } {
  if (isEnvAdminPasswordSet()) {
    return {
      ok: false,
      error: 'كلمة المرور مضبوطة عبر متغير البيئة ADMIN_PASSWORD على الخادم.',
    };
  }

  if (!pendingReset || pendingReset.expiresAt <= Date.now()) {
    pendingReset = null;
    return { ok: false, error: 'انتهت صلاحية رمز التحقق أو لم يتم طلبه. يرجى طلب رمز جديد.' };
  }

  if (typeof newPassword !== 'string' || newPassword.trim().length < 6) {
    return { ok: false, error: 'يجب أن تتكون كلمة المرور الجديدة من 6 أحرف على الأقل.' };
  }

  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!/^\d{6}$/.test(code)) {
    pendingReset.failedAttempts += 1;
    if (pendingReset.failedAttempts >= MAX_RESET_VERIFY_ATTEMPTS) {
      pendingReset = null;
    }
    return { ok: false, error: 'رمز التحقق غير صحيح (يجب أن يكون 6 أرقام).' };
  }

  const expected = Buffer.from(pendingReset.codeHash, 'hex');
  const derived = hashPasswordScrypt(code, pendingReset.codeSalt);
  const valid = expected.length === derived.length && crypto.timingSafeEqual(expected, derived);

  if (!valid) {
    pendingReset.failedAttempts += 1;
    if (pendingReset.failedAttempts >= MAX_RESET_VERIFY_ATTEMPTS) {
      pendingReset = null;
      return { ok: false, error: 'تم إلغاء الرمز لكثرة المحاولات الخاطئة. يرجى طلب رمز جديد.' };
    }
    return { ok: false, error: 'رمز التحقق غير صحيح.' };
  }

  pendingReset = null;
  const state = loadServerState();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasswordScrypt(newPassword, salt).toString('hex');

  persistServerState({
    config: state.config,
    auth: {
      ...state.auth,
      claimedPasswordSalt: salt,
      claimedPasswordHash: hash,
      claimedAt: new Date().toISOString(),
    },
  });

  return { ok: true };
}

export function verifyAdminPassword(candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }

  const envPassword = process.env.ADMIN_PASSWORD?.trim();
  if (envPassword && envPassword.length > 0) {
    const a = crypto.createHash('sha256').update(candidate).digest();
    const b = crypto.createHash('sha256').update(envPassword).digest();
    return crypto.timingSafeEqual(a, b);
  }

  const state = loadServerState();
  if (!state.auth.claimedPasswordSalt || !state.auth.claimedPasswordHash) {
    return false;
  }

  const expected = Buffer.from(state.auth.claimedPasswordHash, 'hex');
  const derived = hashPasswordScrypt(candidate, state.auth.claimedPasswordSalt);
  if (expected.length !== derived.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, derived);
}

export function issueAdminToken(): { token: string; expiresAt: number } {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'admin',
      iat: now,
      exp: expiresAt,
      nonce: crypto.randomBytes(8).toString('hex'),
    })
  ).toString('base64url');

  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

export function verifyAdminToken(token: string | undefined): boolean {
  if (!token || typeof token !== 'string') {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return false;
  }
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) {
    return false;
  }

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig);
  const expectedBuf = Buffer.from(expectedSig);
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return false;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    return decoded.sub === 'admin' && typeof decoded.exp === 'number' && decoded.exp > Date.now();
  } catch {
    return false;
  }
}

const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (!record || record.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return { allowed: true };
  }
  if (record.count >= 10) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((record.resetAt - now) / 1000),
    };
  }
  record.count += 1;
  return { allowed: true };
}

export function resetLoginRateLimit(ip: string): void {
  loginAttempts.delete(ip);
}

const resetAttempts = new Map<string, { count: number; resetAt: number }>();

export function checkResetRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const record = resetAttempts.get(ip);
  if (!record || record.resetAt <= now) {
    resetAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return { allowed: true };
  }
  if (record.count >= 5) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((record.resetAt - now) / 1000),
    };
  }
  record.count += 1;
  return { allowed: true };
}
