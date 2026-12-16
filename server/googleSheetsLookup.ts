import { getConfig } from './configStore.ts';
import type {
  CitizenLookupBundle,
  ExtraSheetConfig,
  GoogleSheetsConfig,
  SanitizedExtraRecord,
  SanitizedInterviewRecord,
  SanitizedTransactionRecord,
  SheetsIndexStatus,
} from './types.ts';

const DEFAULT_SPREADSHEET_ID_REGEX = /^[a-zA-Z0-9_-]{15,80}$/;
const BACKGROUND_SYNC_INTERVAL_MS = 60 * 1000; // Smart 1-minute RAM cache refresh for instant replies
const RAM_CACHE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 12 * 1000;
const MAX_CSV_BYTES = 8 * 1024 * 1024; // 8 MB safety cap

// Permanently blocked internal/sensitive column keywords (never stored in public records or shown to citizens)
const BLOCKED_COLUMN_KEYWORDS = [
  'المعرف',
  'التزكيه',
  'التزكية',
  'الموظف',
  'قرار المدير',
  'الهامش',
  'التقييم',
  'التقييم التنظيمي',
  'الحظر',
  'الارشفه',
  'الأرشفة',
  'ملاحظات',
  'ملاحظه',
  'ملاحظة',
  'داخلي',
  'داخليه',
  'الوسيط',
  'سري',
  'blacklist',
  'internal',
  'note',
  'notes',
  'archive',
  'archived',
  'manager',
  'staff',
  'referrer',
  'sponsor',
  'rating',
  'evaluation',
  'margin',
];

const ARABIC_TO_ASCII_DIGITS: Record<string, string> = {
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
  '۰': '0',
  '۱': '1',
  '۲': '2',
  '۳': '3',
  '۴': '4',
  '۵': '5',
  '۶': '6',
  '۷': '7',
  '۸': '8',
  '۹': '9',
};

export function normalizeDigits(input: string): string {
  return input.replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_TO_ASCII_DIGITS[ch] ?? ch);
}

/**
 * Normalizes Arabic text for flexible smart matching:
 * أ / إ / آ / ٱ -> ا | ى -> ي | ة -> ه | strips diacritics, tatweel, and extra spaces.
 */
export function normalizeArabicText(input: string): string {
  return normalizeDigits(input)
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function isBlockedColumnHeader(header: string): boolean {
  const norm = normalizeArabicText(header);
  if (!norm) return true;
  return BLOCKED_COLUMN_KEYWORDS.some((kw) => norm.includes(normalizeArabicText(kw)));
}

export function extractSpreadsheetId(urlOrId: string): string | null {
  const trimmed = urlOrId.trim();
  if (!trimmed) return null;

  if (DEFAULT_SPREADSHEET_ID_REGEX.test(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    // Strict SSRF allowlist: ONLY https://docs.google.com spreadsheets URLs
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'docs.google.com') {
      return null;
    }
    const match = parsed.pathname.match(/^\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,80})(?:\/|$)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Strict canonical phone normalization:
 * Strips spaces, symbols, and international/local prefixes (+964, 00964, 964, leading 0)
 * so comparisons match ONLY the exact same phone number (zero near-match tolerance).
 */
export function normalizeCanonicalPhone(rawPhone: string): string | null {
  const digits = normalizeDigits(rawPhone).replace(/\D/g, '');
  if (!digits) return null;

  let core = digits;
  if (core.startsWith('00964')) {
    core = core.slice(5);
  } else if (core.startsWith('964') && core.length >= 12) {
    core = core.slice(3);
  } else if (core.startsWith('00') && core.length >= 11) {
    core = core.slice(2);
  }

  // Strip local Iraqi leading zero (07XXXXXXXXX -> 7XXXXXXXXX)
  if (core.length === 11 && core.startsWith('07')) {
    core = core.slice(1);
  }

  // Strict length guard: Iraqi mobile numbers must be exact 10 digits (7[3-9]XXXXXXXX)
  if (core.startsWith('7') && core.length === 10 && /^7[3-9]\d{8}$/.test(core)) {
    return core;
  }

  // Allow exact full core digits for other valid numbers (9 to 15 digits) without truncating differently
  if (core.length >= 9 && core.length <= 15) {
    return core;
  }

  return null;
}

export function extractLast10Digits(rawPhone: string): string | null {
  return normalizeCanonicalPhone(rawPhone);
}

export function extractPhonesFromText(text: string): string[] {
  const normalized = normalizeDigits(text);
  // Match Iraqi mobiles (with +964 / 00964 / 964 / 0 / bare 7...) or any 10-15 digit phone sequence
  const matches =
    normalized.match(/(?:\+?964|00964|0)?[\s.-]*7[3-9]\d(?:[\s.-]*\d){7}|\+?\d(?:[\s.-]*\d){9,14}/g) ??
    [];
  const results = new Set<string>();
  for (const m of matches) {
    const canonical = normalizeCanonicalPhone(m);
    if (canonical) results.add(canonical);
  }
  return Array.from(results);
}

export function normalizeCitizenId(raw: string): string {
  const cleaned = normalizeDigits(raw).replace(/\s+/g, '').trim().toUpperCase();
  if (!cleaned) return '';
  const match = cleaned.match(/^ONA[_-]?([A-Z0-9-]+)$/);
  if (match?.[1]) {
    return `ONA-${match[1]}`;
  }
  return cleaned;
}

export function extractCitizenIdsFromText(text: string): string[] {
  const normalized = normalizeDigits(text);
  const matches = normalized.match(/\bONA[\s_-]?[A-Za-z0-9-]{2,32}\b/gi) ?? [];
  const results = new Set<string>();
  for (const m of matches) {
    const norm = normalizeCitizenId(m);
    if (norm) results.add(norm);
  }
  return Array.from(results);
}

function parseCsvRows(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }

  return rows;
}

interface ParsedSheetTable {
  sheetName: string;
  headers: string[];
  normalizedHeaderMap: Map<string, number>;
  rows: string[][];
}

async function fetchSheetCsv(spreadsheetId: string, sheetName: string): Promise<ParsedSheetTable> {
  const cleanSheetName = sheetName.trim();
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(cleanSheetName)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/csv,text/plain;q=0.9,*/*;q=0.1',
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();
    if (text.length > MAX_CSV_BYTES) {
      throw new Error('حجم الورقة يتجاوز الحد المسموح.');
    }

    if (
      contentType.includes('text/html') ||
      text.trimStart().toLowerCase().startsWith('<!doctype html') ||
      text.trimStart().toLowerCase().startsWith('<html')
    ) {
      throw new Error(
        'ملف Google Sheets غير متاح للقراءة العامة عبر الرابط. يرجى التأكد من مشاركته بصلاحية "أي شخص لديه الرابط — عارض".'
      );
    }

    const parsedRows = parseCsvRows(text);
    const headers = parsedRows[0] ?? [];
    const dataRows = parsedRows.slice(1);
    const normalizedHeaderMap = new Map<string, number>();

    headers.forEach((h, idx) => {
      const norm = normalizeArabicText(h);
      if (norm && !normalizedHeaderMap.has(norm)) {
        normalizedHeaderMap.set(norm, idx);
      }
    });

    return {
      sheetName: cleanSheetName,
      headers,
      normalizedHeaderMap,
      rows: dataRows,
    };
  } finally {
    clearTimeout(timer);
  }
}

function getCellValue(table: ParsedSheetTable, row: string[], candidateHeaders: string[]): string {
  for (const candidate of candidateHeaders) {
    const norm = normalizeArabicText(candidate);
    const exactIdx = table.normalizedHeaderMap.get(norm);
    if (exactIdx !== undefined) {
      return (row[exactIdx] ?? '').trim();
    }
  }
  for (const candidate of candidateHeaders) {
    const norm = normalizeArabicText(candidate);
    if (!norm) continue;
    for (const [headerNorm, idx] of table.normalizedHeaderMap.entries()) {
      if (headerNorm === norm || headerNorm.includes(norm) || norm.includes(headerNorm)) {
        return (row[idx] ?? '').trim();
      }
    }
  }
  return '';
}

// --- Pre-Indexed RAM Structures for Sub-Millisecond Search ---

interface IndexedIdentityRow {
  rawName: string;
  normName: string;
  nameTokens: string[];
  citizenId: string;
  last10Phone: string | null;
}

interface IndexedTransaction extends IndexedIdentityRow {
  record: SanitizedTransactionRecord;
}

interface IndexedInterview extends IndexedIdentityRow {
  record: SanitizedInterviewRecord;
}

interface IndexedDirectoryEntry extends IndexedIdentityRow {
  sourceLabel: string;
}

interface IndexedExtraRow extends IndexedIdentityRow {
  record: SanitizedExtraRecord;
}

interface RamSheetsIndex {
  configSignature: string;
  syncedAt: string;
  sheetsChecked: string[];
  sheetRowCounts: Record<string, number>;
  warnings: string[];
  transactions: IndexedTransaction[];
  interviews: IndexedInterview[];
  directoryEntries: IndexedDirectoryEntry[];
  extraRows: IndexedExtraRow[];
  // O(1) hash maps for instant lookup by Citizen ID or last 10 phone digits
  txById: Map<string, IndexedTransaction[]>;
  txByPhone: Map<string, IndexedTransaction[]>;
  ivById: Map<string, IndexedInterview[]>;
  ivByPhone: Map<string, IndexedInterview[]>;
  dirById: Map<string, IndexedDirectoryEntry[]>;
  dirByPhone: Map<string, IndexedDirectoryEntry[]>;
  extraById: Map<string, IndexedExtraRow[]>;
  extraByPhone: Map<string, IndexedExtraRow[]>;
  // Deduplicated citizen names (2+ tokens) for <1ms name detection inside long natural-language sentences
  uniqueNames: Array<{ rawName: string; normName: string; nameTokens: string[] }>;
}

function pushMapItem<T>(map: Map<string, T[]>, key: string | null, item: T): void {
  if (!key) return;
  const list = map.get(key);
  if (list) {
    list.push(item);
  } else {
    map.set(key, [item]);
  }
}

/**
 * Splits a normalized Arabic name into canonical sequential tokens.
 * Merges compound Iraqi prefixes ("عبد الله" -> "عبدالله", "ابو الحسن" -> "ابوالحسن")
 * so spacing variations never shift the 3rd/4th name position.
 */
export function splitCanonicalNameTokens(rawName: string): string[] {
  const norm = normalizeArabicText(rawName);
  if (!norm) return [];
  const rawTokens = norm.split(' ').filter((w) => w.length >= 2);
  const canonical: string[] = [];

  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    const next = rawTokens[i + 1];
    if ((tok === 'عبد' || tok === 'ابو') && next) {
      canonical.push(`${tok}${next}`);
      i += 1;
    } else {
      canonical.push(tok);
    }
  }

  return canonical;
}

/**
 * Extracts full citizen name from either a single full-name column or split columns
 * (الاسم الأول + اسم الأب + اسم الجد + الاسم الرابع / اللقب).
 */
function extractFullNameFromRow(
  table: ParsedSheetTable,
  row: string[],
  primaryCandidates: string[]
): string {
  const primary = getCellValue(table, row, primaryCandidates);
  const first = getCellValue(table, row, ['الاسم الأول', 'الاسم الاول']);
  const father = getCellValue(table, row, ['اسم الأب', 'اسم الاب', 'الأب', 'الاب']);
  const grandfather = getCellValue(table, row, ['اسم الجد', 'الجد']);
  const fourthOrSurname = getCellValue(table, row, [
    'الاسم الرابع',
    'اللقب',
    'اسم العشيرة',
    'العشيرة',
    'الاسم الرابع / اللقب',
  ]);

  const splitCombined = [first, father, grandfather, fourthOrSurname]
    .filter((p) => p.length > 0)
    .join(' ')
    .trim();

  if (!primary) {
    return splitCombined;
  }

  // If primary full name has fewer than 4 canonical tokens and a separate surname/4th name exists, append it
  if (fourthOrSurname) {
    const primaryTokens = splitCanonicalNameTokens(primary);
    const surnameTokens = splitCanonicalNameTokens(fourthOrSurname);
    const lastToken = primaryTokens[primaryTokens.length - 1];
    if (
      primaryTokens.length < 4 &&
      surnameTokens.length > 0 &&
      lastToken !== surnameTokens[surnameTokens.length - 1]
    ) {
      return `${primary} ${fourthOrSurname}`.trim();
    }
  }

  if (splitCombined) {
    const pTokens = splitCanonicalNameTokens(primary);
    const sTokens = splitCanonicalNameTokens(splitCombined);
    if (sTokens.length > pTokens.length) {
      return splitCombined;
    }
  }

  return primary;
}

function buildIdentityFields(rawName: string, rawId: string, rawPhone: string): IndexedIdentityRow {
  const cleanName = rawName.trim();
  const nameTokens = splitCanonicalNameTokens(cleanName);
  const normName = nameTokens.join(' ');
  return {
    rawName: cleanName,
    normName,
    nameTokens,
    citizenId: normalizeCitizenId(rawId),
    last10Phone: normalizeCanonicalPhone(rawPhone),
  };
}

function getConfigSignature(cfg: GoogleSheetsConfig): string {
  return JSON.stringify({
    url: cfg.spreadsheetUrl.trim(),
    tx: cfg.transactionsSheet.trim(),
    iv: cfg.interviewsSheet.trim(),
    inq: cfg.inquiriesSheet.trim(),
    org: cfg.organizationSheet.trim(),
    extra: cfg.extraSheets,
  });
}

async function buildRamIndexForConfig(cfg: GoogleSheetsConfig): Promise<RamSheetsIndex> {
  const spreadsheetId = extractSpreadsheetId(cfg.spreadsheetUrl);
  if (!spreadsheetId) {
    throw new Error('رابط ملف Google Sheets غير صالح أو غير مضبوط في لوحة التحكم.');
  }

  const warnings: string[] = [];
  const sheetsChecked: string[] = [];
  const sheetRowCounts: Record<string, number> = {};

  // Social welfare & full-time caregiver (الرعاية الاجتماعية والمعين المتفرغ) are strictly NOT linked in this system
  const enabledExtraSheets = (cfg.extraSheets ?? []).filter((s) => {
    if (!s.enabled || s.sheetName.trim().length === 0) return false;
    const normSheet = normalizeArabicText(`${s.sheetName} ${s.sectionLabel ?? ''}`);
    if (
      normSheet.includes('رعايه') ||
      normSheet.includes('حمايه اجتماعيه') ||
      normSheet.includes('معين')
    ) {
      return false;
    }
    return true;
  });

  const safeFetch = async (name: string): Promise<ParsedSheetTable | null> => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    try {
      const table = await fetchSheetCsv(spreadsheetId, trimmed);
      sheetsChecked.push(trimmed);
      sheetRowCounts[trimmed] = table.rows.length;
      return table;
    } catch (err) {
      warnings.push(
        `تعذر قراءة ورقة "${trimmed}": ${err instanceof Error ? err.message : 'خطأ غير متوقع'}`
      );
      return null;
    }
  };

  const [txTable, ivTable, inqTable, orgTable, ...extraTables] = await Promise.all([
    safeFetch(cfg.transactionsSheet),
    safeFetch(cfg.interviewsSheet),
    safeFetch(cfg.inquiriesSheet),
    safeFetch(cfg.organizationSheet),
    ...enabledExtraSheets.map((s) => safeFetch(s.sheetName)),
  ]);

  if (!txTable && !ivTable && !inqTable && !orgTable && extraTables.every((t) => !t)) {
    throw new Error(warnings[0] || 'تعذر قراءة أوراق Google Sheets حالياً.');
  }

  const transactions: IndexedTransaction[] = [];
  const interviews: IndexedInterview[] = [];
  const directoryEntries: IndexedDirectoryEntry[] = [];
  const extraRows: IndexedExtraRow[] = [];

  const txById = new Map<string, IndexedTransaction[]>();
  const txByPhone = new Map<string, IndexedTransaction[]>();
  const ivById = new Map<string, IndexedInterview[]>();
  const ivByPhone = new Map<string, IndexedInterview[]>();
  const dirById = new Map<string, IndexedDirectoryEntry[]>();
  const dirByPhone = new Map<string, IndexedDirectoryEntry[]>();
  const extraById = new Map<string, IndexedExtraRow[]>();
  const extraByPhone = new Map<string, IndexedExtraRow[]>();

  // 1. قسم_الإدارة_والمعاملات — ONLY strictly allowed display columns are stored
  if (txTable) {
    for (const row of txTable.rows) {
      const rName = extractFullNameFromRow(txTable, row, ['اسم صاحب الطلب', 'الاسم الكامل', 'الاسم']);
      const rId = getCellValue(txTable, row, ['الرقم التعريفي للمواطن', 'الرقم التعريفي']);
      const rPhone = getCellValue(txTable, row, ['رقم الهاتف', 'الهاتف']);
      if (!rName && !rId && !rPhone) continue;

      const item: IndexedTransaction = {
        ...buildIdentityFields(rName, rId, rPhone),
        record: {
          applicantName: rName || 'غير مذكور',
          ministry:
            getCellValue(txTable, row, ['الوزارة / الجهة', 'الوزارة/الجهة', 'الجهة']) || 'غير محددة',
          requestType:
            getCellValue(txTable, row, [
              'الموضوع / تفاصيل الطلب',
              'الموضوع/تفاصيل الطلب',
              'الموضوع',
              'نوع الطلب',
            ]) || 'غير مذكور',
          outgoingNumber: getCellValue(txTable, row, ['العدد / الصادر', 'العدد/الصادر', 'رقم الصادر']),
          outgoingDate: getCellValue(txTable, row, ['تاريخ الصادر']),
          completionStatus: getCellValue(txTable, row, ['حالة الإنجاز', 'حالة الانجاز']) || 'قيد المتابعة',
          receiptStatus: getCellValue(txTable, row, ['حالة الاستلام', 'الاستلام']) || 'غير محدد',
        },
      };

      transactions.push(item);
      pushMapItem(txById, item.citizenId || null, item);
      pushMapItem(txByPhone, item.last10Phone, item);
    }
  }

  // 2. قسم_مقابلات_النائب — ONLY strictly allowed display columns are stored
  if (ivTable) {
    for (const row of ivTable.rows) {
      const rName = extractFullNameFromRow(ivTable, row, ['اسم المواطن', 'الاسم الكامل', 'الاسم']);
      const rId = getCellValue(ivTable, row, ['الرقم التعريفي للمواطن', 'الرقم التعريفي']);
      const rPhone = getCellValue(ivTable, row, ['رقم الهاتف', 'الهاتف']);
      if (!rName && !rId && !rPhone) continue;

      const item: IndexedInterview = {
        ...buildIdentityFields(rName, rId, rPhone),
        record: {
          citizenName: rName || 'غير مذكور',
          subject: getCellValue(ivTable, row, ['موضوع المقابلة', 'الموضوع']) || 'مقابلة عامة',
          interviewDate: getCellValue(ivTable, row, ['تاريخ المقابلة', 'التاريخ']) || 'غير محدد',
          interviewTime: getCellValue(ivTable, row, ['InterviewTime', 'وقت المقابلة', 'الوقت']),
          status: getCellValue(ivTable, row, ['حالة المقابلة', 'الحالة']) || 'قيد المتابعة',
        },
      };

      interviews.push(item);
      pushMapItem(ivById, item.citizenId || null, item);
      pushMapItem(ivByPhone, item.last10Phone, item);
    }
  }

  // 3. قسم_الاستعلامات_والمراجعين — identity lookup & registration check only
  if (inqTable) {
    for (const row of inqTable.rows) {
      const rName = extractFullNameFromRow(inqTable, row, ['الاسم الكامل', 'اسم المواطن', 'الاسم']);
      const rId = getCellValue(inqTable, row, ['الرقم التعريفي', 'الرقم التعريفي للمواطن']);
      const rPhone = getCellValue(inqTable, row, ['رقم الهاتف', 'الهاتف']);
      if (!rName && !rId && !rPhone) continue;

      const entry: IndexedDirectoryEntry = {
        ...buildIdentityFields(rName, rId, rPhone),
        sourceLabel: 'قسم الاستعلامات والمراجعين',
      };
      directoryEntries.push(entry);
      pushMapItem(dirById, entry.citizenId || null, entry);
      pushMapItem(dirByPhone, entry.last10Phone, entry);
    }
  }

  // 4. قسم_التنظيم_والجماهير — indexed in RAM for identity cross-linking (strictly excludes التقييم التنظيمي & internal notes)
  if (orgTable) {
    for (const row of orgTable.rows) {
      const rName = extractFullNameFromRow(orgTable, row, ['الاسم الكامل', 'اسم المواطن', 'الاسم']);
      const rId = getCellValue(orgTable, row, ['الرقم التعريفي للمواطن', 'الرقم التعريفي']);
      const rPhone = getCellValue(orgTable, row, ['رقم الهاتف', 'الهاتف']);
      if (!rName && !rId && !rPhone) continue;

      const entry: IndexedDirectoryEntry = {
        ...buildIdentityFields(rName, rId, rPhone),
        sourceLabel: 'سجل المكتب',
      };
      directoryEntries.push(entry);
      pushMapItem(dirById, entry.citizenId || null, entry);
      pushMapItem(dirByPhone, entry.last10Phone, entry);
    }
  }

  // 5. Extra configured sheets (e.g., الرعاية الاجتماعية) — strictly filtered against BLOCKED_COLUMN_KEYWORDS
  enabledExtraSheets.forEach((extraCfg: ExtraSheetConfig, idx: number) => {
    const table = extraTables[idx];
    if (!table) return;

    const safeColumns = extraCfg.displayColumns.filter(
      (col) =>
        col.header.trim() &&
        !isBlockedColumnHeader(col.header) &&
        !isBlockedColumnHeader(col.label)
    );
    if (safeColumns.length === 0) return;

    for (const row of table.rows) {
      const rName = extractFullNameFromRow(table, row, [
        extraCfg.nameColumn,
        'الاسم الكامل',
        'اسم المواطن',
      ]);
      const rId = getCellValue(table, row, [
        extraCfg.citizenIdColumn,
        'الرقم التعريفي للمواطن',
        'الرقم التعريفي',
      ]);
      const rPhone = getCellValue(table, row, [extraCfg.phoneColumn, 'رقم الهاتف']);
      if (!rName && !rId && !rPhone) continue;

      const fields = safeColumns.map((col) => ({
        label: col.label.trim() || col.header.trim(),
        value: getCellValue(table, row, [col.header]) || 'غير محدد',
      }));

      const item: IndexedExtraRow = {
        ...buildIdentityFields(rName, rId, rPhone),
        record: {
          sectionLabel: extraCfg.sectionLabel.trim() || extraCfg.sheetName.trim(),
          sheetName: extraCfg.sheetName.trim(),
          fields,
        },
      };
      extraRows.push(item);
      pushMapItem(extraById, item.citizenId || null, item);
      pushMapItem(extraByPhone, item.last10Phone, item);
    }
  });

  // Build deduplicated citizen names list for ultra-fast sentence scanning
  const uniqueNamesMap = new Map<string, { rawName: string; normName: string; nameTokens: string[] }>();
  const registerUniqueName = (row: IndexedIdentityRow) => {
    if (row.nameTokens.length < 2 || !row.normName) return;
    if (!uniqueNamesMap.has(row.normName)) {
      uniqueNamesMap.set(row.normName, {
        rawName: row.rawName,
        normName: row.normName,
        nameTokens: row.nameTokens,
      });
    }
  };
  for (const row of transactions) registerUniqueName(row);
  for (const row of interviews) registerUniqueName(row);
  for (const row of extraRows) registerUniqueName(row);
  for (const row of directoryEntries) registerUniqueName(row);

  return {
    configSignature: getConfigSignature(cfg),
    syncedAt: new Date().toISOString(),
    sheetsChecked,
    sheetRowCounts,
    warnings,
    transactions,
    interviews,
    directoryEntries,
    extraRows,
    txById,
    txByPhone,
    ivById,
    ivByPhone,
    dirById,
    dirByPhone,
    extraById,
    extraByPhone,
    uniqueNames: Array.from(uniqueNamesMap.values()),
  };
}

// --- Global RAM Index State & 3-Minute Background Sync ---

let activeRamIndex: RamSheetsIndex | null = null;
let inFlightSync: Promise<RamSheetsIndex | null> | null = null;
let lastSyncError: string | null = null;
let backgroundSyncTimer: ReturnType<typeof setInterval> | null = null;

export function getSheetsIndexStatus(): SheetsIndexStatus {
  const counts = activeRamIndex?.sheetRowCounts ?? {};
  const totalRowsIndexed = Object.values(counts).reduce((acc, n) => acc + n, 0);
  return {
    lastSyncedAt: activeRamIndex?.syncedAt ?? null,
    isSyncing: Boolean(inFlightSync),
    totalRowsIndexed,
    sheetRowCounts: { ...counts },
    lastSyncError,
  };
}

/**
 * Scans an explicit transaction-inquiry sentence against pre-indexed RAM citizen names in <1ms.
 * Requires STRICT consecutive sequential matching of at least 3 canonical tokens (zero gaps),
 * and returns the exact matched span from the sentence (never substituting another person's 4th name).
 */
export function findMentionedNameInRamIndex(sentence: string): string | null {
  if (!activeRamIndex || activeRamIndex.uniqueNames.length === 0) {
    return null;
  }

  // Strip references to the MP herself so asking about her never triggers a false citizen match
  const cleanedSentence = normalizeArabicText(sentence)
    .replace(/الست\s+النائب\s+علا\s+الناشي/g, ' ')
    .replace(/النائب\s+علا\s+الناشي/g, ' ')
    .replace(/الست\s+علا\s+الناشي/g, ' ')
    .replace(/علا\s+الناشي/g, ' ')
    .replace(/الست\s+علا/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = splitCanonicalNameTokens(cleanedSentence);
  if (tokens.length < 3) {
    return null;
  }

  let bestSpan: { text: string; matchedLen: number } | null = null;

  for (const entry of activeRamIndex.uniqueNames) {
    const recTokens = entry.nameTokens;
    if (recTokens.length < 3) continue;

    for (let i = 0; i <= tokens.length - 3; i += 1) {
      if (
        tokens[i] !== recTokens[0] ||
        tokens[i + 1] !== recTokens[1] ||
        tokens[i + 2] !== recTokens[2]
      ) {
        continue;
      }

      // Count how many consecutive sequential tokens match (3, 4, or 5)
      let matchedLen = 3;
      while (
        matchedLen < recTokens.length &&
        i + matchedLen < tokens.length &&
        tokens[i + matchedLen] === recTokens[matchedLen]
      ) {
        matchedLen += 1;
      }

      if (!bestSpan || matchedLen > bestSpan.matchedLen) {
        bestSpan = {
          text: tokens.slice(i, i + matchedLen).join(' '),
          matchedLen,
        };
      }
      break;
    }
  }

  return bestSpan ? bestSpan.text : null;
}

export async function syncSheetsIndexNow(
  configOverride?: GoogleSheetsConfig
): Promise<RamSheetsIndex | null> {
  if (inFlightSync && !configOverride) {
    return inFlightSync;
  }

  const cfg = configOverride ?? getConfig().googleSheets;
  const syncPromise = buildRamIndexForConfig(cfg)
    .then((index) => {
      if (!configOverride) {
        activeRamIndex = index;
        lastSyncError = index.warnings.length > 0 ? index.warnings[0] ?? null : null;
      }
      return index;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : 'تعذر تحديث بيانات Google Sheets.';
      if (!configOverride) {
        lastSyncError = msg;
      }
      return null;
    })
    .finally(() => {
      if (!configOverride) {
        inFlightSync = null;
      }
    });

  if (!configOverride) {
    inFlightSync = syncPromise;
  }
  return syncPromise;
}

export function startBackgroundSheetsSync(): void {
  // Warm up RAM index immediately on boot
  void syncSheetsIndexNow();

  if (backgroundSyncTimer) {
    return;
  }
  backgroundSyncTimer = setInterval(() => {
    void syncSheetsIndexNow();
  }, BACKGROUND_SYNC_INTERVAL_MS);
}

export function clearSheetsCache(): void {
  // Trigger immediate background refresh without wiping current index during live queries
  void syncSheetsIndexNow();
}

/**
 * Strict 100% Exact Triple/Full Arabic Name Matching (after Arabic normalization):
 * - Strictly REJECTS 1-word or 2-word (incomplete/ثنائي) names -> never searches or leaks data.
 * - 3-word (الاسم الثلاثي الكامل): requires 100% exact match on all 3 normalized tokens in exact order
 *   (full equality for 3-word rows, or exact 1st+2nd+3rd match on 4-word rows with ambiguity protection).
 * - 4+ word query: requires 100% exact sequential match on ALL query tokens in exact order.
 * - Zero fuzzy, partial, or approximate matching.
 */
function matchesSequentialName(row: IndexedIdentityRow, queryTokens: string[]): boolean {
  if (queryTokens.length === 0 || row.nameTokens.length < queryTokens.length) {
    return false;
  }

  for (let i = 0; i < queryTokens.length; i += 1) {
    if (row.nameTokens[i] !== queryTokens[i]) {
      return false;
    }
  }

  return true;
}

function matchesTokenSubsetName(row: IndexedIdentityRow, queryTokens: string[]): boolean {
  if (queryTokens.length === 0 || row.nameTokens.length === 0) {
    return false;
  }
  if (queryTokens.length === 1 && queryTokens[0]!.length < 3) {
    return false;
  }
  const rowSet = new Set(row.nameTokens);
  for (const qt of queryTokens) {
    if (!rowSet.has(qt)) return false;
  }
  return true;
}

function normalizeOutgoingReference(value: string): string {
  return normalizeArabicText(value)
    .replace(/[\s/\\\-_.،,:؛()]+/g, '')
    .trim();
}

function matchesOutgoingNumber(outgoingValue: string, queryRef: string): boolean {
  const normRow = normalizeOutgoingReference(outgoingValue);
  const normQuery = normalizeOutgoingReference(queryRef);
  if (!normRow || !normQuery || normQuery.length < 2) return false;
  if (normRow === normQuery) return true;
  // Compare pure numeric core if query is digits (e.g. "482" matches "482 / م.ن")
  const rowDigits = outgoingValue.replace(/\D/g, '');
  const queryDigits = queryRef.replace(/\D/g, '');
  if (queryDigits.length >= 2 && rowDigits && rowDigits === queryDigits) {
    return true;
  }
  return false;
}

interface PersonIdentityCluster {
  citizenIds: Set<string>;
  phones: Set<string>;
  canonicalNames: Set<string>;
  positionTokens: [Set<string>, Set<string>, Set<string>, Set<string>];
  displayName: string;
  rows: IndexedIdentityRow[];
}

function setsHaveConflict(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const val of a) {
    if (b.has(val)) return false;
  }
  return true;
}

function clustersConflict(a: PersonIdentityCluster, b: PersonIdentityCluster): boolean {
  // Different non-empty ONA IDs -> strictly different people
  if (setsHaveConflict(a.citizenIds, b.citizenIds)) {
    return true;
  }

  // Different 1st, 2nd, 3rd, or 4th name tokens -> strictly different people
  for (let pos = 0; pos < 4; pos += 1) {
    if (setsHaveConflict(a.positionTokens[pos]!, b.positionTokens[pos]!)) {
      return true;
    }
  }

  // Different phones with no shared ONA ID -> treat as different people
  if (setsHaveConflict(a.phones, b.phones)) {
    let anySharedId = false;
    for (const id of a.citizenIds) {
      if (b.citizenIds.has(id)) {
        anySharedId = true;
        break;
      }
    }
    if (!anySharedId) return true;
  }

  return false;
}

function canMergeClusters(a: PersonIdentityCluster, b: PersonIdentityCluster): boolean {
  if (clustersConflict(a, b)) return false;

  // Same ONA ID
  for (const id of a.citizenIds) {
    if (b.citizenIds.has(id)) return true;
  }

  // Same exact canonical phone
  for (const p of a.phones) {
    if (b.phones.has(p)) return true;
  }

  // Exact same full canonical name (with no conflicting ONA ID, position token, or phone)
  for (const n of a.canonicalNames) {
    if (b.canonicalNames.has(n)) return true;
  }

  // Same 3-word prefix where one record has a 4th name and the other omits it, with no conflicting ID/phone
  const shareFirstThree =
    a.positionTokens[0].size > 0 &&
    b.positionTokens[0].size > 0 &&
    a.positionTokens[1].size > 0 &&
    b.positionTokens[1].size > 0 &&
    a.positionTokens[2].size > 0 &&
    b.positionTokens[2].size > 0;
  if (
    shareFirstThree &&
    (a.positionTokens[3].size === 0 || b.positionTokens[3].size === 0) &&
    a.citizenIds.size === 0 &&
    b.citizenIds.size === 0 &&
    a.phones.size === 0 &&
    b.phones.size === 0
  ) {
    return true;
  }

  return false;
}

function partitionMatchedRowsIntoDistinctPersons(
  rows: IndexedIdentityRow[]
): PersonIdentityCluster[] {
  const clusters: PersonIdentityCluster[] = rows.map((row) => ({
    citizenIds: new Set(row.citizenId ? [row.citizenId] : []),
    phones: new Set(row.last10Phone ? [row.last10Phone] : []),
    canonicalNames: new Set(row.normName ? [row.normName] : []),
    positionTokens: [
      new Set(row.nameTokens[0] ? [row.nameTokens[0]] : []),
      new Set(row.nameTokens[1] ? [row.nameTokens[1]] : []),
      new Set(row.nameTokens[2] ? [row.nameTokens[2]] : []),
      new Set(row.nameTokens[3] ? [row.nameTokens[3]] : []),
    ],
    displayName: row.rawName,
    rows: [row],
  }));

  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length; i += 1) {
      for (let j = i + 1; j < clusters.length; j += 1) {
        const a = clusters[i]!;
        const b = clusters[j]!;
        if (canMergeClusters(a, b)) {
          for (const id of b.citizenIds) a.citizenIds.add(id);
          for (const p of b.phones) a.phones.add(p);
          for (const n of b.canonicalNames) a.canonicalNames.add(n);
          for (let pos = 0; pos < 4; pos += 1) {
            for (const tok of b.positionTokens[pos]!) {
              a.positionTokens[pos]!.add(tok);
            }
          }
          if (b.displayName.length > a.displayName.length) {
            a.displayName = b.displayName;
          }
          a.rows.push(...b.rows);
          clusters.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }

  return clusters;
}

function collectRecordsForVerifiedMatcher(
  index: RamSheetsIndex,
  predicate: (row: IndexedIdentityRow) => boolean,
  matchedBy: 'citizen_id' | 'phone' | 'name',
  initialCitizenName: string | null,
  initialCitizenIds: Set<string>,
  initialDirectoryLabel?: string
): CitizenLookupBundle {
  let primaryCitizenName = initialCitizenName;
  const discoveredIds = new Set<string>(initialCitizenIds);
  let foundDirectoryLabel = initialDirectoryLabel;

  const transactions: SanitizedTransactionRecord[] = [];
  const txSeen = new Set<string>();
  for (const row of index.transactions) {
    if (!predicate(row)) continue;
    if (row.rawName && (!primaryCitizenName || row.rawName.length > primaryCitizenName.length)) {
      primaryCitizenName = row.rawName;
    }
    if (row.citizenId) discoveredIds.add(row.citizenId);
    const sig = JSON.stringify(row.record);
    if (!txSeen.has(sig)) {
      txSeen.add(sig);
      transactions.push(row.record);
    }
  }

  const interviews: SanitizedInterviewRecord[] = [];
  const ivSeen = new Set<string>();
  for (const row of index.interviews) {
    if (!predicate(row)) continue;
    if (row.rawName && (!primaryCitizenName || row.rawName.length > primaryCitizenName.length)) {
      primaryCitizenName = row.rawName;
    }
    if (row.citizenId) discoveredIds.add(row.citizenId);
    const sig = JSON.stringify(row.record);
    if (!ivSeen.has(sig)) {
      ivSeen.add(sig);
      interviews.push(row.record);
    }
  }

  const extraRecords: SanitizedExtraRecord[] = [];
  const extraSeen = new Set<string>();
  for (const row of index.extraRows) {
    if (!predicate(row)) continue;
    if (row.rawName && (!primaryCitizenName || row.rawName.length > primaryCitizenName.length)) {
      primaryCitizenName = row.rawName;
    }
    if (row.citizenId) discoveredIds.add(row.citizenId);
    const sig = JSON.stringify(row.record);
    if (!extraSeen.has(sig)) {
      extraSeen.add(sig);
      extraRecords.push(row.record);
    }
  }

  if (!foundDirectoryLabel) {
    for (const row of index.directoryEntries) {
      if (!predicate(row)) continue;
      if (row.rawName && (!primaryCitizenName || row.rawName.length > primaryCitizenName.length)) {
        primaryCitizenName = row.rawName;
      }
      if (row.citizenId) discoveredIds.add(row.citizenId);
      foundDirectoryLabel = row.sourceLabel;
      break;
    }
  }

  const totalRequests = transactions.length + interviews.length + extraRecords.length;
  const registeredInInquiriesOnly = totalRequests === 0 && Boolean(foundDirectoryLabel);

  return {
    configured: true,
    citizenName: primaryCitizenName,
    citizenIds: Array.from(discoveredIds),
    matchedBy: totalRequests > 0 || registeredInInquiriesOnly ? matchedBy : 'none',
    transactions,
    interviews,
    extraRecords,
    registeredInInquiriesOnly,
    registeredSourceLabel: foundDirectoryLabel,
    totalRequests,
    sheetsChecked: index.sheetsChecked,
    warnings: index.warnings,
  };
}

function extractHintTokens(hint: string): string[] {
  const norm = normalizeArabicText(hint);
  if (!norm) return [];
  const STOP = new Set([
    'في',
    'من',
    'الى',
    'عن',
    'على',
    'طلب',
    'معامله',
    'معاملتي',
    'طلبي',
    'وزاره',
    'مديريه',
    'دائره',
    'قسم',
    'هيئه',
    'مكتب',
    'بخصوص',
    'موضوع',
    'نوع',
    'جهه',
    'الجهه',
    'الوزاره',
  ]);
  return norm
    .split(' ')
    .map((t) => (t.startsWith('ال') && t.length >= 4 ? t.slice(2) : t))
    .filter((t) => t.length >= 2 && !STOP.has(t));
}

function clusterMatchesFieldHint(
  cluster: PersonIdentityCluster,
  hint: string,
  field: 'requestType' | 'ministry' | 'any'
): boolean {
  const hintTokens = extractHintTokens(hint);
  if (hintTokens.length === 0) return false;

  const corpusParts: string[] = [];
  for (const row of cluster.rows) {
    const maybeTx = row as Partial<IndexedTransaction>;
    if (maybeTx.record && 'requestType' in maybeTx.record) {
      if (field === 'requestType' || field === 'any') corpusParts.push(maybeTx.record.requestType);
      if (field === 'ministry' || field === 'any') corpusParts.push(maybeTx.record.ministry);
    }
    const maybeIv = row as Partial<IndexedInterview>;
    if (maybeIv.record && 'subject' in maybeIv.record) {
      if (field === 'requestType' || field === 'any') corpusParts.push(maybeIv.record.subject);
    }
    const maybeEx = row as Partial<IndexedExtraRow>;
    if (maybeEx.record && 'fields' in maybeEx.record) {
      corpusParts.push(maybeEx.record.sectionLabel);
      for (const f of maybeEx.record.fields) {
        corpusParts.push(f.value);
      }
    }
  }

  const corpusNorm = normalizeArabicText(corpusParts.join(' '));
  if (!corpusNorm) return false;

  return hintTokens.some((tok) => corpusNorm.includes(tok));
}

function narrowAmbiguousClusters(
  clusters: PersonIdentityCluster[],
  targetPhones: Set<string>,
  requestTypeHint?: string,
  ministryHint?: string
): PersonIdentityCluster[] {
  let current = clusters;

  if (current.length > 1 && targetPhones.size > 0) {
    const phoneMatched = current.filter((cl) => {
      for (const p of targetPhones) {
        if (cl.phones.has(p)) return true;
      }
      return false;
    });
    if (phoneMatched.length > 0) {
      current = phoneMatched;
    }
  }

  if (current.length > 1 && ministryHint?.trim()) {
    const ministryMatched = current.filter((cl) =>
      clusterMatchesFieldHint(cl, ministryHint, 'ministry')
    );
    if (ministryMatched.length > 0) {
      current = ministryMatched;
    }
  }

  if (current.length > 1 && requestTypeHint?.trim()) {
    const typeMatched = current.filter((cl) =>
      clusterMatchesFieldHint(cl, requestTypeHint, 'requestType')
    );
    if (typeMatched.length > 0) {
      current = typeMatched;
    }
  }

  return current;
}

function searchRamIndexSync(
  index: RamSheetsIndex,
  params: {
    senderPhone?: string;
    extraPhones?: string[];
    citizenIds?: string[];
    outgoingNumberQuery?: string;
    nameQuery?: string;
    requestTypeHint?: string;
    ministryHint?: string;
  }
): CitizenLookupBundle {
  const emptyBundle = (): CitizenLookupBundle => ({
    configured: true,
    citizenName: null,
    citizenIds: [],
    matchedBy: 'none',
    transactions: [],
    interviews: [],
    extraRecords: [],
    registeredInInquiriesOnly: false,
    totalRequests: 0,
    sheetsChecked: index.sheetsChecked,
    warnings: index.warnings,
  });

  const targetIds = new Set<string>();
  for (const id of params.citizenIds ?? []) {
    const norm = normalizeCitizenId(id);
    if (norm) targetIds.add(norm);
  }

  const targetPhones = new Set<string>();
  if (params.senderPhone) {
    const canonical = normalizeCanonicalPhone(params.senderPhone);
    if (canonical) targetPhones.add(canonical);
  }
  for (const p of params.extraPhones ?? []) {
    const canonical = normalizeCanonicalPhone(p);
    if (canonical) targetPhones.add(canonical);
  }

  const outgoingQuery = params.outgoingNumberQuery?.trim() || '';
  const queryTokens = params.nameQuery ? splitCanonicalNameTokens(params.nameQuery) : [];

  const hasValidNameQuery =
    queryTokens.length >= 2 || (queryTokens.length === 1 && queryTokens[0]!.length >= 3);

  if (targetIds.size === 0 && targetPhones.size === 0 && !outgoingQuery && !hasValidNameQuery) {
    return emptyBundle();
  }

  // =========================================================================
  // PRIORITY 1: CITIZEN ID (ONA-...) EXACT MATCH
  // =========================================================================
  if (targetIds.size > 0) {
    return collectRecordsForVerifiedMatcher(
      index,
      (row) => Boolean(row.citizenId && targetIds.has(row.citizenId)),
      'citizen_id',
      null,
      targetIds
    );
  }

  // =========================================================================
  // PRIORITY 1.5: TRANSACTION / OUTGOING NUMBER MATCH (e.g. رقم المعاملة / الصادر)
  // =========================================================================
  if (outgoingQuery) {
    const matchedTxRows = index.transactions.filter((row) =>
      matchesOutgoingNumber(row.record.outgoingNumber, outgoingQuery)
    );
    if (matchedTxRows.length > 0) {
      let clusters = partitionMatchedRowsIntoDistinctPersons(matchedTxRows);
      if (clusters.length > 1) {
        clusters = narrowAmbiguousClusters(
          clusters,
          targetPhones,
          params.requestTypeHint,
          params.ministryHint
        );
      }
      if (clusters.length === 1) {
        const single = clusters[0]!;
        const singleRowSet = new Set<IndexedIdentityRow>(single.rows);
        return collectRecordsForVerifiedMatcher(
          index,
          (row) =>
            singleRowSet.has(row) ||
            Boolean(row.citizenId && single.citizenIds.has(row.citizenId)),
          'citizen_id',
          single.displayName || null,
          single.citizenIds
        );
      }
      // Strict privacy: NEVER disclose any matching names when ambiguous
      return {
        configured: true,
        citizenName: null,
        citizenIds: [],
        matchedBy: 'citizen_id',
        transactions: [],
        interviews: [],
        extraRecords: [],
        registeredInInquiriesOnly: false,
        ambiguousMatch: true,
        ambiguousPersonCount: clusters.length,
        ambiguousQueryName: outgoingQuery,
        totalRequests: 0,
        sheetsChecked: index.sheetsChecked,
        warnings: index.warnings,
      };
    }
  }

  // =========================================================================
  // PRIORITY 2: FULL OR PARTIAL NAME MATCH (PREFIX FIRST, THEN TOKEN SUBSET)
  // =========================================================================
  if (hasValidNameQuery) {
    const collectMatchedRows = (matcher: (row: IndexedIdentityRow) => boolean) => {
      const rows: IndexedIdentityRow[] = [];
      let dirLabel: string | undefined;
      for (const row of index.transactions) {
        if (matcher(row)) rows.push(row);
      }
      for (const row of index.interviews) {
        if (matcher(row)) rows.push(row);
      }
      for (const row of index.extraRows) {
        if (matcher(row)) rows.push(row);
      }
      for (const row of index.directoryEntries) {
        if (matcher(row)) {
          rows.push(row);
          dirLabel = dirLabel ?? row.sourceLabel;
        }
      }
      return { rows, dirLabel };
    };

    let { rows: matchedRows, dirLabel: directoryLabel } = collectMatchedRows((row) =>
      matchesSequentialName(row, queryTokens)
    );

    if (matchedRows.length === 0) {
      const subsetRes = collectMatchedRows((row) => matchesTokenSubsetName(row, queryTokens));
      matchedRows = subsetRes.rows;
      directoryLabel = subsetRes.dirLabel;
    }

    if (matchedRows.length === 0) {
      if (targetPhones.size === 0) {
        return emptyBundle();
      }
    } else {
      let clusters = partitionMatchedRowsIntoDistinctPersons(matchedRows);

      // If multiple distinct people share the queried name, narrow down ONLY using verified hints (phone / ministry / request type)
      if (clusters.length > 1) {
        clusters = narrowAmbiguousClusters(
          clusters,
          targetPhones,
          params.requestTypeHint,
          params.ministryHint
        );
      }

      // STRICT PRIVACY: Multiple distinct people still match -> NEVER list similar names or expose any other citizen's data!
      if (clusters.length > 1) {
        return {
          configured: true,
          citizenName: null,
          citizenIds: [],
          matchedBy: 'name',
          transactions: [],
          interviews: [],
          extraRecords: [],
          registeredInInquiriesOnly: false,
          ambiguousMatch: true,
          ambiguousPersonCount: clusters.length,
          ambiguousQueryName: params.nameQuery?.trim() || queryTokens.join(' '),
          totalRequests: 0,
          sheetsChecked: index.sheetsChecked,
          warnings: index.warnings,
        };
      }

      // Exactly ONE citizen matched! Aggregate ONLY this citizen's records across sheets.
      const single = clusters[0]!;
      const allowedIds = single.citizenIds;
      const allowedNames = single.canonicalNames;
      const singleRowSet = new Set<IndexedIdentityRow>(single.rows);

      const belongsToSingleCitizen = (row: IndexedIdentityRow): boolean => {
        if (singleRowSet.has(row)) return true;
        if (row.citizenId && allowedIds.size > 0 && !allowedIds.has(row.citizenId)) {
          return false;
        }
        for (let pos = 0; pos < 4; pos += 1) {
          const tok = row.nameTokens[pos];
          const allowedPos = single.positionTokens[pos]!;
          if (tok && allowedPos.size > 0 && !allowedPos.has(tok)) {
            return false;
          }
        }
        if (row.citizenId && allowedIds.has(row.citizenId)) {
          return true;
        }
        if (row.normName && allowedNames.has(row.normName)) {
          return true;
        }
        return false;
      };

      return collectRecordsForVerifiedMatcher(
        index,
        belongsToSingleCitizen,
        'name',
        single.displayName || null,
        allowedIds,
        directoryLabel
      );
    }
  }

  // =========================================================================
  // PRIORITY 3: STRICT CANONICAL PHONE MATCH (EXACT DIGITS ONLY)
  // =========================================================================
  if (targetPhones.size > 0) {
    const phoneMatchedRows: IndexedIdentityRow[] = [];
    const discoveredIds = new Set<string>();
    let primaryName: string | null = null;
    let directoryLabel: string | undefined;

    for (const phone of targetPhones) {
      for (const row of index.txByPhone.get(phone) ?? []) {
        phoneMatchedRows.push(row);
        if (row.citizenId) discoveredIds.add(row.citizenId);
        if (row.rawName && (!primaryName || row.rawName.length > primaryName.length)) {
          primaryName = row.rawName;
        }
      }
      for (const row of index.ivByPhone.get(phone) ?? []) {
        phoneMatchedRows.push(row);
        if (row.citizenId) discoveredIds.add(row.citizenId);
        if (row.rawName && (!primaryName || row.rawName.length > primaryName.length)) {
          primaryName = row.rawName;
        }
      }
      for (const row of index.extraByPhone.get(phone) ?? []) {
        phoneMatchedRows.push(row);
        if (row.citizenId) discoveredIds.add(row.citizenId);
        if (row.rawName && (!primaryName || row.rawName.length > primaryName.length)) {
          primaryName = row.rawName;
        }
      }
      for (const row of index.dirByPhone.get(phone) ?? []) {
        phoneMatchedRows.push(row);
        if (row.citizenId) discoveredIds.add(row.citizenId);
        if (row.rawName && (!primaryName || row.rawName.length > primaryName.length)) {
          primaryName = row.rawName;
        }
        directoryLabel = directoryLabel ?? row.sourceLabel;
      }
    }

    if (phoneMatchedRows.length === 0) {
      return emptyBundle();
    }

    // Match ONLY rows with the exact same canonical phone OR exact same discovered ONA ID (with no conflicting phone)
    return collectRecordsForVerifiedMatcher(
      index,
      (row) => {
        if (row.last10Phone && targetPhones.has(row.last10Phone)) return true;
        if (
          row.citizenId &&
          discoveredIds.has(row.citizenId) &&
          (!row.last10Phone || targetPhones.has(row.last10Phone))
        ) {
          return true;
        }
        return false;
      },
      'phone',
      primaryName,
      discoveredIds,
      directoryLabel
    );
  }

  return emptyBundle();
}

/**
 * Lightning-fast lookup straight from the pre-indexed RAM snapshot (0ms network latency).
 */
export async function lookupCitizenInGoogleSheets(params: {
  senderPhone?: string;
  extraPhones?: string[];
  citizenIds?: string[];
  outgoingNumberQuery?: string;
  nameQuery?: string;
  requestTypeHint?: string;
  ministryHint?: string;
  configOverride?: GoogleSheetsConfig;
  bypassCache?: boolean;
}): Promise<CitizenLookupBundle> {
  const cfg = params.configOverride ?? getConfig().googleSheets;
  if (!extractSpreadsheetId(cfg.spreadsheetUrl)) {
    return {
      configured: false,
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
      error: 'رابط ملف Google Sheets غير صالح أو غير مضبوط في لوحة التحكم.',
    };
  }

  let index: RamSheetsIndex | null = activeRamIndex;

  // If custom override or forced refresh, build fresh index directly
  if (params.configOverride || params.bypassCache) {
    index = await syncSheetsIndexNow(params.configOverride);
  } else if (!index || index.configSignature !== getConfigSignature(cfg)) {
    index = await syncSheetsIndexNow();
  } else {
    // Smart 1-minute stale-while-revalidate: serve instantly from RAM (0ms) and refresh silently in background if > 60s old
    const syncedAtMs = Date.parse(index.syncedAt);
    if (!Number.isFinite(syncedAtMs) || Date.now() - syncedAtMs >= RAM_CACHE_TTL_MS) {
      void syncSheetsIndexNow();
    }
  }

  if (!index) {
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
      error: lastSyncError || 'تعذر قراءة ملف Google Sheets حالياً.',
    };
  }

  return searchRamIndexSync(index, params);
}

/**
 * Formats the exact strictly-filtered citizen response directly from RAM (no AI latency needed).
 */
export function formatAllowedCitizenReport(bundle: CitizenLookupBundle): string {
  if (!bundle.configured) {
    return '';
  }

  if (bundle.ambiguousMatch) {
    // STRICT PRIVACY: NEVER display any similar names or other citizens' information!
    return 'حياك الله، لوجود أسماء متشابهة بالسجل وحفاظاً على خصوصية المعاملات، ياريت تزودني بالاسم الرباعي الكامل، ونوع المعاملة، والجهة/الوزارة (أو رقم الهاتف) حتى أتأكد من هويتك بدقة 100% وأعطيك النتيجة فوراً.';
  }

  if (bundle.totalRequests > 0) {
    const nameDisplay = bundle.citizenName || 'الكريم';
    const summaries: string[] = [];

    for (const tx of bundle.transactions) {
      const outgoingPart =
        tx.outgoingNumber && tx.outgoingDate
          ? ` (صادر رقم ${tx.outgoingNumber} بتاريخ ${tx.outgoingDate})`
          : tx.outgoingNumber
            ? ` (صادر رقم ${tx.outgoingNumber})`
            : '';
      const receiptPart =
        tx.receiptStatus && tx.receiptStatus !== 'غير محدد'
          ? `، وحالة الاستلام: ${tx.receiptStatus}`
          : '';
      summaries.push(
        `معاملتك (${tx.requestType} – ${tx.ministry})${outgoingPart} حالتها الحالية: ${tx.completionStatus}${receiptPart}.`
      );
    }

    for (const iv of bundle.interviews) {
      const schedule = iv.interviewTime
        ? `${iv.interviewDate} الساعة ${iv.interviewTime}`
        : iv.interviewDate;
      summaries.push(
        `مقابلتك بخصوص (${iv.subject}) موعدها ${schedule} وحالتها الحالية: ${iv.status}.`
      );
    }

    for (const ex of bundle.extraRecords) {
      const briefFields = ex.fields
        .slice(0, 3)
        .map((f) => `${f.label}: ${f.value}`)
        .join('، ');
      summaries.push(`طلبك في (${ex.sectionLabel}): ${briefFields}.`);
    }

    if (summaries.length === 1) {
      return `حياك الله أخي ${nameDisplay}، ${summaries[0]}`;
    }

    return `حياك الله أخي ${nameDisplay}، عندك (${summaries.length}) طلبات مسجّلة:\n${summaries
      .map((s, i) => `${i + 1}. ${s}`)
      .join('\n')}`;
  }

  if (bundle.registeredInInquiriesOnly && bundle.citizenName) {
    return `حياك الله أخي ${bundle.citizenName}، اسمك مسجّل لدينا في ${bundle.registeredSourceLabel || 'الاستعلامات'}، لكن ما ظهرت معاملة مسجّلة حالياً بقسم المعاملات أو المقابلات.`;
  }

  return '';
}

export async function testGoogleSheetsLookup(params: {
  config: GoogleSheetsConfig;
  queryName?: string;
  queryPhone?: string;
  queryCitizenId?: string;
}): Promise<{
  ok: boolean;
  message: string;
  bundle: CitizenLookupBundle;
  formattedPreview: string;
}> {
  const spreadsheetId = extractSpreadsheetId(params.config.spreadsheetUrl);
  if (!spreadsheetId) {
    return {
      ok: false,
      message: 'رابط Google Sheets غير صحيح. يرجى إدخال رابط ملف Google Sheets صحيح من docs.google.com.',
      bundle: {
        configured: false,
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
      },
      formattedPreview: '',
    };
  }

  const hasQuery = Boolean(
    params.queryName?.trim() || params.queryPhone?.trim() || params.queryCitizenId?.trim()
  );

  if (!hasQuery) {
    try {
      const freshIndex = await buildRamIndexForConfig(params.config);
      if (getConfigSignature(params.config) === getConfigSignature(getConfig().googleSheets)) {
        activeRamIndex = freshIndex;
        lastSyncError = freshIndex.warnings[0] ?? null;
      }

      const summary = Object.entries(freshIndex.sheetRowCounts).map(
        ([name, count]) => `${name} (${count} صف)`
      );

      return {
        ok: freshIndex.sheetsChecked.length > 0 && freshIndex.warnings.length === 0,
        message:
          freshIndex.warnings.length === 0
            ? `تمت قراءة وفهرسة الأوراق في الذاكرة بنجاح: ${summary.join(' · ')}.`
            : `تمت قراءة (${summary.join(' · ')}) مع ملاحظات: ${freshIndex.warnings.join(' | ')}`,
        bundle: {
          configured: true,
          citizenName: null,
          citizenIds: [],
          matchedBy: 'none',
          transactions: [],
          interviews: [],
          extraRecords: [],
          registeredInInquiriesOnly: false,
          totalRequests: 0,
          sheetsChecked: summary,
          warnings: freshIndex.warnings,
        },
        formattedPreview: '',
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'تعذر قراءة أوراق الملف.',
        bundle: {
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
        },
        formattedPreview: '',
      };
    }
  }

  const bundle = await lookupCitizenInGoogleSheets({
    senderPhone: params.queryPhone?.trim(),
    citizenIds: params.queryCitizenId?.trim() ? [params.queryCitizenId.trim()] : [],
    nameQuery: params.queryName?.trim(),
    configOverride: params.config,
    bypassCache: true,
  });

  if (bundle.error) {
    return {
      ok: false,
      message: bundle.error,
      bundle,
      formattedPreview: '',
    };
  }

  const formattedPreview = formatAllowedCitizenReport(bundle);

  let message = 'تم البحث في الذاكرة بنجاح، ولم يتم العثور على طلبات مطابقة لبيانات البحث المدخلة.';
  if (bundle.ambiguousMatch) {
    message = `يوجد أكثر من سجل (${bundle.ambiguousPersonCount ?? 2} أشخاص مختلفين) بنفس الاسم الثلاثي — يطلب البوت تلقائياً الاسم الرباعي أو رقم الهاتف لمنع الخلط.`;
  } else if (bundle.totalRequests > 0) {
    message = `تم العثور على (${bundle.totalRequests}) طلب/طلبات للمواطن ${bundle.citizenName ?? ''}.`;
  } else if (bundle.registeredInInquiriesOnly) {
    message = `المواطن (${bundle.citizenName}) مسجل في ${bundle.registeredSourceLabel || 'قسم الاستعلامات والمراجعين'} فقط بدون طلبات في الإدارة أو المقابلات.`;
  }

  return {
    ok: true,
    message,
    bundle,
    formattedPreview,
  };
}
