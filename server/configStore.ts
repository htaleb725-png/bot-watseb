import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  MpPresenceStatus,
  PersistedServerState,
  SupabaseMappingConfig,
  TrainingDirective,
} from './types.ts';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data');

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

export function createDefaultConfig(): AppConfig {
  const now = new Date().toISOString();
  return {
    botEnabled: true,
    manualPauseMinutes: 5,
    officeInfo: {
      officeName: 'مكتب النائب علا الناشي',
      address: 'الناصرية — حي الشموخ، مقابل مجمع تينا السكني',
      workingHours: 'من الساعة 8:00 صباحاً حتى الساعة 12:00 ظهراً',
      mpPresenceStatus: 'absent',
      mpPresenceNote:
        'الست النائب علا الناشي غير متواجدة في المكتب حالياً، والمكتب مفتوح لاستقبال معاملات واستفسارات المواطنين خلال أوقات الدوام الرسمي.',
    },
    customInstructions:
      'استقبل المراجعين بترحيب عراقي لائق ومحترم، ووضّح موقع المكتب وأوقات الدوام الرسمي عند السؤال. إذا سأل المراجع عن معاملته، اعتمد فقط على البيانات المسجلة في سجل المعاملات بدون أي توقعات غير مؤكدة.',
    directives: [
      {
        id: 'dir-presence-default',
        title: 'تواجد الست النائب علا الناشي',
        content:
          'إذا سأل المواطن عن إمكانية مقابلة الست النائب اليوم، اعتمد بدقة على حالة التواجد المحددة في الإعدادات ولا تعطِ موعداً شخصياً مؤكداً بدون توجيه من الإدارة.',
        enabled: true,
        updatedAt: now,
      },
      {
        id: 'dir-hours-default',
        title: 'الدوام والعنوان الرسمي',
        content:
          'مراجعة المكتب تكون في الناصرية — حي الشموخ مقابل مجمع تينا السكني، من الساعة 8 صباحاً لغاية 12 ظهراً.',
        enabled: true,
        updatedAt: now,
      },
    ],
    supabaseMapping: {
      tableName: 'transactions',
      nameColumn: 'full_name',
      phoneColumn: 'phone',
      ministryColumn: 'ministry',
      statusColumn: 'status',
      receiptColumn: 'received_status',
    },
    updatedAt: now,
  };
}

let cachedState: PersistedServerState | null = null;

function mergeWithDefaults(raw: Partial<PersistedServerState> | null): PersistedServerState {
  const defaults = createDefaultConfig();
  const rawConfig = raw?.config;

  const validPresence: MpPresenceStatus[] = ['present', 'absent', 'baghdad', 'delegated'];
  const mpPresenceStatus: MpPresenceStatus =
    rawConfig?.officeInfo?.mpPresenceStatus &&
    validPresence.includes(rawConfig.officeInfo.mpPresenceStatus)
      ? rawConfig.officeInfo.mpPresenceStatus
      : defaults.officeInfo.mpPresenceStatus;

  const config: AppConfig = {
    botEnabled:
      typeof rawConfig?.botEnabled === 'boolean' ? rawConfig.botEnabled : defaults.botEnabled,
    manualPauseMinutes:
      typeof rawConfig?.manualPauseMinutes === 'number' &&
      rawConfig.manualPauseMinutes >= 1 &&
      rawConfig.manualPauseMinutes <= 60
        ? Math.round(rawConfig.manualPauseMinutes)
        : 5,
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
          .map((d) => ({
            id: d.id,
            title: d.title.trim().slice(0, 140),
            content: d.content.trim().slice(0, 1200),
            enabled: Boolean(d.enabled),
            updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : new Date().toISOString(),
          }))
      : defaults.directives,
    supabaseMapping: {
      tableName:
        rawConfig?.supabaseMapping?.tableName?.trim() || defaults.supabaseMapping.tableName,
      nameColumn:
        rawConfig?.supabaseMapping?.nameColumn?.trim() || defaults.supabaseMapping.nameColumn,
      phoneColumn:
        rawConfig?.supabaseMapping?.phoneColumn?.trim() || defaults.supabaseMapping.phoneColumn,
      ministryColumn:
        rawConfig?.supabaseMapping?.ministryColumn?.trim() ||
        defaults.supabaseMapping.ministryColumn,
      statusColumn:
        rawConfig?.supabaseMapping?.statusColumn?.trim() || defaults.supabaseMapping.statusColumn,
      receiptColumn:
        rawConfig?.supabaseMapping?.receiptColumn?.trim() || defaults.supabaseMapping.receiptColumn,
    },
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

const VALID_IDENTIFIER_REGEX = /^[\p{L}\p{N}_]{1,64}$/u;

export function isValidSqlIdentifier(value: string): boolean {
  return VALID_IDENTIFIER_REGEX.test(value.trim());
}

export function validateSupabaseMapping(mapping: SupabaseMappingConfig): string | null {
  const fields: Array<{ key: keyof SupabaseMappingConfig; label: string }> = [
    { key: 'tableName', label: 'اسم الجدول' },
    { key: 'nameColumn', label: 'عمود الاسم' },
    { key: 'phoneColumn', label: 'عمود الهاتف' },
    { key: 'ministryColumn', label: 'عمود الجهة / الوزارة' },
    { key: 'statusColumn', label: 'عمود حالة المعاملة' },
    { key: 'receiptColumn', label: 'عمود الاستلام' },
  ];

  for (const field of fields) {
    const val = mapping[field.key]?.trim() ?? '';
    if (!val) {
      return `يرجى إدخال ${field.label}.`;
    }
    if (!isValidSqlIdentifier(val)) {
      return `قيمة "${field.label}" يجب أن تحتوي على أحرف وأرقام والشرطة السفلية (_) فقط بدون مسافات أو رموز خاصة.`;
    }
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
    supabaseMapping: {
      ...state.config.supabaseMapping,
      ...(patch.supabaseMapping ?? {}),
    },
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
const RESET_CODE_TTL_MS = 15 * 60 * 1000; // 15 minutes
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
      error: 'لم يتم ربط بريد Gmail للاسترداد بعد.',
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
      error: 'البريد الإلكتروني المدخل لا يطابق بريد Gmail المرتبط بلوحة التحكم.',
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

  // Consume single-use challenge and save the new scrypt password hash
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

// Simple in-memory login rate limiter (10 attempts / 15 min per IP)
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

// Separate stricter rate limiter for password reset email requests (5 attempts / 15 min per IP)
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
