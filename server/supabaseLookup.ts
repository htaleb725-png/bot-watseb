import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getConfig, validateSupabaseMapping } from './configStore.ts';
import type { SanitizedCitizenRecord, SupabaseMappingConfig } from './types.ts';

let cachedClient: SupabaseClient | null = null;
let cachedKeySignature = '';

export function isSupabaseConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_KEY?.trim());
}

function getSupabaseClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_KEY?.trim();
  if (!url || !key) {
    return null;
  }
  const sig = `${url}|${key.length}`;
  if (cachedClient && cachedKeySignature === sig) {
    return cachedClient;
  }
  cachedClient = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  cachedKeySignature = sig;
  return cachedClient;
}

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
 * Extracts the last 10 digits of a phone number (e.g. +9647801234567 or 07801234567 -> 7801234567).
 */
export function extractLast10Digits(rawPhone: string): string | null {
  const normalized = normalizeDigits(rawPhone).replace(/\D/g, '');
  if (normalized.length < 10) {
    return null;
  }
  return normalized.slice(-10);
}

/**
 * Extracts any Iraqi-like phone numbers written inside a message body.
 */
export function extractPhonesFromText(text: string): string[] {
  const normalized = normalizeDigits(text);
  const matches = normalized.match(/(?:\+?964|00964|0)?7[3-9]\d[\s-]?\d{3}[\s-]?\d{4}/g) ?? [];
  const results = new Set<string>();
  for (const m of matches) {
    const last10 = extractLast10Digits(m);
    if (last10) {
      results.add(last10);
    }
  }
  return Array.from(results);
}

function sanitizeNameSearchTerm(raw: string): string {
  return raw
    .replace(/[%_,()*\\'";<>`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function buildAllowedSelectClause(mapping: SupabaseMappingConfig): string {
  // Strictly select ONLY the 4 citizen-facing columns (name, ministry, status, receipt).
  // Internal notes, referrer/sponsor names, or any other columns are NEVER fetched.
  const uniqueCols = Array.from(
    new Set([
      mapping.nameColumn.trim(),
      mapping.ministryColumn.trim(),
      mapping.statusColumn.trim(),
      mapping.receiptColumn.trim(),
    ])
  );
  return uniqueCols.join(',');
}

function mapRowsToSanitizedRecords(
  rows: Record<string, unknown>[],
  mapping: SupabaseMappingConfig
): SanitizedCitizenRecord[] {
  const seen = new Set<string>();
  const records: SanitizedCitizenRecord[] = [];

  for (const row of rows) {
    const record: SanitizedCitizenRecord = {
      name: String(row[mapping.nameColumn] ?? 'غير مذكور').trim() || 'غير مذكور',
      ministry: String(row[mapping.ministryColumn] ?? 'غير محددة').trim() || 'غير محددة',
      status: String(row[mapping.statusColumn] ?? 'قيد المتابعة').trim() || 'قيد المتابعة',
      receipt: String(row[mapping.receiptColumn] ?? 'غير محدد').trim() || 'غير محدد',
    };
    const key = `${record.name}|${record.ministry}|${record.status}|${record.receipt}`;
    if (!seen.has(key)) {
      seen.add(key);
      records.push(record);
    }
  }

  return records;
}

export interface LookupResult {
  configured: boolean;
  records: SanitizedCitizenRecord[];
  matchedBy: 'phone' | 'name' | 'none';
  error?: string;
}

export async function lookupCitizenTransactions(params: {
  senderPhone?: string;
  extraPhones?: string[];
  nameQuery?: string;
  mappingOverride?: SupabaseMappingConfig;
}): Promise<LookupResult> {
  const client = getSupabaseClient();
  if (!client) {
    return {
      configured: false,
      records: [],
      matchedBy: 'none',
      error: 'متغيرات البيئة SUPABASE_URL و SUPABASE_KEY غير مضبوطة على الخادم.',
    };
  }

  const mapping = params.mappingOverride ?? getConfig().supabaseMapping;
  const validationError = validateSupabaseMapping(mapping);
  if (validationError) {
    return {
      configured: true,
      records: [],
      matchedBy: 'none',
      error: validationError,
    };
  }

  const selectClause = buildAllowedSelectClause(mapping);
  const tableName = mapping.tableName.trim();
  const phoneCol = mapping.phoneColumn.trim();
  const nameCol = mapping.nameColumn.trim();

  // 1. Try matching by last 10 digits of phone numbers (sender phone + any phone typed in text)
  const phoneCandidates = new Set<string>();
  if (params.senderPhone) {
    const last10 = extractLast10Digits(params.senderPhone);
    if (last10) phoneCandidates.add(last10);
  }
  for (const extra of params.extraPhones ?? []) {
    const last10 = extractLast10Digits(extra);
    if (last10) phoneCandidates.add(last10);
  }

  for (const last10 of phoneCandidates) {
    // Match exact trailing 10 digits (covers 0780..., 780..., 964780..., +964780...)
    const { data, error } = await client
      .from(tableName)
      .select(selectClause)
      .ilike(phoneCol, `%${last10}`)
      .limit(6);

    if (error) {
      return {
        configured: true,
        records: [],
        matchedBy: 'none',
        error: `تعذر الاستعلام من الجدول (${tableName}): ${error.message}`,
      };
    }

    if (Array.isArray(data) && data.length > 0) {
      return {
        configured: true,
        records: mapRowsToSanitizedRecords(
          data as unknown as Record<string, unknown>[],
          mapping
        ),
        matchedBy: 'phone',
      };
    }
  }

  // 2. Fallback: Match by citizen name if provided
  if (params.nameQuery) {
    const cleanedName = sanitizeNameSearchTerm(params.nameQuery);
    if (cleanedName.length >= 3) {
      const { data, error } = await client
        .from(tableName)
        .select(selectClause)
        .ilike(nameCol, `%${cleanedName}%`)
        .limit(6);

      if (error) {
        return {
          configured: true,
          records: [],
          matchedBy: 'none',
          error: `تعذر البحث بالاسم في الجدول (${tableName}): ${error.message}`,
        };
      }

      if (Array.isArray(data) && data.length > 0) {
        return {
          configured: true,
          records: mapRowsToSanitizedRecords(
            data as unknown as Record<string, unknown>[],
            mapping
          ),
          matchedBy: 'name',
        };
      }
    }
  }

  return {
    configured: true,
    records: [],
    matchedBy: 'none',
  };
}

export async function testSupabaseConnection(params: {
  mapping: SupabaseMappingConfig;
  testPhone?: string;
  testName?: string;
}): Promise<{
  ok: boolean;
  message: string;
  records: SanitizedCitizenRecord[];
  matchedBy?: string;
}> {
  if (!isSupabaseConfigured()) {
    return {
      ok: false,
      message: 'يرجى ضبط SUPABASE_URL و SUPABASE_KEY في متغيرات البيئة أولاً.',
      records: [],
    };
  }

  const validationError = validateSupabaseMapping(params.mapping);
  if (validationError) {
    return {
      ok: false,
      message: validationError,
      records: [],
    };
  }

  const client = getSupabaseClient()!;
  const selectClause = buildAllowedSelectClause(params.mapping);

  // Verify table & columns exist by running a 1-row dry-run query first
  const { error: schemaError } = await client
    .from(params.mapping.tableName.trim())
    .select(selectClause)
    .limit(1);

  if (schemaError) {
    return {
      ok: false,
      message: `خطأ في اسم الجدول أو الأعمدة: ${schemaError.message}`,
      records: [],
    };
  }

  if (!params.testPhone?.trim() && !params.testName?.trim()) {
    return {
      ok: true,
      message: 'تم التحقق من الاتصال بـ Supabase ومن صحة أسماء الجدول والأعمدة المسموحة بنجاح.',
      records: [],
    };
  }

  const lookup = await lookupCitizenTransactions({
    senderPhone: params.testPhone?.trim(),
    nameQuery: params.testName?.trim(),
    mappingOverride: params.mapping,
  });

  if (lookup.error) {
    return {
      ok: false,
      message: lookup.error,
      records: [],
    };
  }

  return {
    ok: true,
    message:
      lookup.records.length > 0
        ? `تم العثور على ${lookup.records.length} معاملة مطابقة (عبر ${lookup.matchedBy === 'phone' ? 'رقم الهاتف' : 'الاسم'}).`
        : 'الاتصال سليم والأعمدة صحيحة، ولم يتم العثور على سجل مطابق لقيمة الاختبار المدخلة.',
    records: lookup.records,
    matchedBy: lookup.matchedBy,
  };
}
