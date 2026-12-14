import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './configStore.ts';
import type {
  AppConfig,
  CitizenLookupBundle,
  DigitalCardItem,
  DigitalInquiryCard,
} from './types.ts';

const CARD_ID_REGEX = /^[A-Za-z0-9_-]{12,32}$/;
const CARD_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days validity
const MAX_STORED_CARDS = 1000;

let cardsCache: Map<string, DigitalInquiryCard> | null = null;
let observedPublicBaseUrl = '';

function getCardsFilePath(): string {
  return path.join(getDataDir(), 'digital_cards.json');
}

function loadCardsStore(): Map<string, DigitalInquiryCard> {
  if (cardsCache) {
    return cardsCache;
  }

  const map = new Map<string, DigitalInquiryCard>();
  const filePath = getCardsFilePath();

  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const now = Date.now();
        for (const entry of parsed) {
          if (
            entry &&
            typeof entry === 'object' &&
            typeof (entry as DigitalInquiryCard).id === 'string' &&
            CARD_ID_REGEX.test((entry as DigitalInquiryCard).id)
          ) {
            const card = entry as DigitalInquiryCard;
            const exp = Date.parse(card.expiresAt);
            if (!Number.isFinite(exp) || exp > now) {
              map.set(card.id, card);
            }
          }
        }
      }
    }
  } catch {
    // Start with empty card store if file is unreadable
  }

  cardsCache = map;
  return map;
}

function persistCardsStore(store: Map<string, DigitalInquiryCard>): void {
  const now = Date.now();
  const validCards: DigitalInquiryCard[] = [];

  for (const [id, card] of store.entries()) {
    const exp = Date.parse(card.expiresAt);
    if (Number.isFinite(exp) && exp <= now) {
      store.delete(id);
    } else {
      validCards.push(card);
    }
  }

  // Keep most recent MAX_STORED_CARDS entries
  if (validCards.length > MAX_STORED_CARDS) {
    validCards.sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt));
    const kept = validCards.slice(0, MAX_STORED_CARDS);
    store.clear();
    for (const c of kept) {
      store.set(c.id, c);
    }
  }

  try {
    const filePath = getCardsFilePath();
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(Array.from(store.values()), null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Keep serving from RAM even if disk write temporarily fails
  }
}

function sanitizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

export function rememberPublicBaseUrl(rawOrigin: string): void {
  const clean = sanitizeBaseUrl(rawOrigin);
  if (!clean) return;
  if (
    clean.includes('127.0.0.1') ||
    clean.includes('localhost') ||
    clean.includes('0.0.0.0')
  ) {
    return;
  }
  observedPublicBaseUrl = clean;
}

export function buildPublicCardUrl(cardId: string): string {
  const envUrl =
    sanitizeBaseUrl(process.env.APP_URL ?? '') ||
    sanitizeBaseUrl(process.env.PUBLIC_URL ?? '') ||
    sanitizeBaseUrl(process.env.RENDER_EXTERNAL_URL ?? '');

  const base = envUrl || observedPublicBaseUrl;
  return base ? `${base}/card/${cardId}` : `/card/${cardId}`;
}

export function createDigitalInquiryCard(
  bundle: CitizenLookupBundle,
  config: AppConfig
): DigitalInquiryCard {
  const store = loadCardsStore();
  const id = crypto.randomBytes(12).toString('base64url');
  const now = Date.now();
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + CARD_TTL_MS).toISOString();

  const settings = config.cardSettings;
  const fieldOrder = settings.fields;
  const citizenNameField = fieldOrder.find((f) => f.key === 'citizenName');
  const showCitizenName = citizenNameField ? citizenNameField.visible : true;
  const citizenNameLabel = citizenNameField?.label || 'الاسم الكامل';
  const showReferenceField =
    fieldOrder.find((f) => f.key === 'referenceNumber')?.visible ?? true;

  const items: DigitalCardItem[] = [];

  // Strictly allowed citizen-facing fields ONLY — zero internal/staff/sensitive data
  for (const tx of bundle.transactions) {
    const outgoingText =
      tx.outgoingNumber && tx.outgoingDate
        ? `${tx.outgoingNumber} — بتاريخ ${tx.outgoingDate}`
        : tx.outgoingNumber || (tx.outgoingDate ? `بتاريخ ${tx.outgoingDate}` : '');

    const publicDetails: Array<{ label: string; value: string }> = [];
    for (const field of fieldOrder) {
      if (!field.visible || field.key === 'citizenName') continue;
      if (field.key === 'requestType') {
        publicDetails.push({ label: field.label, value: tx.requestType || 'غير مذكور' });
      } else if (field.key === 'ministry') {
        publicDetails.push({ label: field.label, value: tx.ministry || 'غير محددة' });
      } else if (field.key === 'referenceNumber') {
        if (outgoingText) {
          publicDetails.push({ label: field.label, value: outgoingText });
        } else if (bundle.citizenIds[0]) {
          publicDetails.push({ label: field.label, value: bundle.citizenIds[0] });
        }
      } else if (field.key === 'status') {
        publicDetails.push({ label: field.label, value: tx.completionStatus || 'قيد المتابعة' });
      } else if (field.key === 'receiptStatus') {
        publicDetails.push({ label: field.label, value: tx.receiptStatus || 'غير محدد' });
      } else if (field.key === 'publicNote' && settings.publicNoteText.trim()) {
        publicDetails.push({ label: field.label, value: settings.publicNoteText.trim() });
      }
    }

    // Ensure at least status is displayed if the admin hid every item field
    if (publicDetails.length === 0) {
      publicDetails.push({
        label: 'الحالة الحالية',
        value: tx.completionStatus || 'قيد المتابعة',
      });
    }

    items.push({
      kind: 'transaction',
      categoryLabel: 'معاملة إدارية',
      title: tx.requestType || 'طلب إداري',
      ministryOrPlace: tx.ministry || 'غير محددة',
      referenceNumber: showReferenceField ? tx.outgoingNumber || undefined : undefined,
      referenceDate: showReferenceField ? tx.outgoingDate || undefined : undefined,
      status: tx.completionStatus || 'قيد المتابعة',
      secondaryStatus:
        tx.receiptStatus && tx.receiptStatus !== 'غير محدد' ? tx.receiptStatus : undefined,
      publicDetails,
    });
  }

  for (const iv of bundle.interviews) {
    const schedule = iv.interviewTime
      ? `${iv.interviewDate} — ${iv.interviewTime}`
      : iv.interviewDate;

    const publicDetails: Array<{ label: string; value: string }> = [];
    for (const field of fieldOrder) {
      if (!field.visible || field.key === 'citizenName') continue;
      if (field.key === 'requestType') {
        publicDetails.push({ label: 'موضوع المقابلة', value: iv.subject || 'مقابلة عامة' });
      } else if (field.key === 'referenceNumber' && schedule) {
        publicDetails.push({ label: 'الموعد', value: schedule });
      } else if (field.key === 'status') {
        publicDetails.push({ label: field.label, value: iv.status || 'قيد المتابعة' });
      } else if (field.key === 'publicNote' && settings.publicNoteText.trim()) {
        publicDetails.push({ label: field.label, value: settings.publicNoteText.trim() });
      }
    }

    if (publicDetails.length === 0) {
      publicDetails.push({ label: 'موضوع المقابلة', value: iv.subject || 'مقابلة عامة' });
      if (schedule) publicDetails.push({ label: 'الموعد', value: schedule });
      publicDetails.push({ label: 'حالة المقابلة', value: iv.status || 'قيد المتابعة' });
    }

    items.push({
      kind: 'interview',
      categoryLabel: 'مقابلة النائب',
      title: iv.subject || 'مقابلة عامة',
      referenceDate: schedule || undefined,
      status: iv.status || 'قيد المتابعة',
      publicDetails,
    });
  }

  for (const ex of bundle.extraRecords) {
    const publicDetails = ex.fields.map((f) => ({
      label: f.label,
      value: f.value,
    }));
    const publicNoteField = fieldOrder.find((f) => f.key === 'publicNote');
    if (publicNoteField?.visible && settings.publicNoteText.trim()) {
      publicDetails.push({
        label: publicNoteField.label,
        value: settings.publicNoteText.trim(),
      });
    }

    items.push({
      kind: 'extra',
      categoryLabel: ex.sectionLabel || 'طلب مسجّل',
      title: ex.sectionLabel || 'طلب مسجّل',
      status: ex.fields[0]?.value || 'قيد المتابعة',
      publicDetails,
    });
  }

  const rawOfficeName = config.officeInfo.officeName?.trim() || '';
  const officeName =
    !rawOfficeName || rawOfficeName === 'مكتب النائب علا الناشي'
      ? 'مكتب النائب علا الناشي في الناصرية'
      : rawOfficeName;
  const officeAddress =
    config.officeInfo.address?.trim() || 'الناصرية – حي الشموخ، مقابل مجمع تينا السكني';
  const officeHours =
    config.officeInfo.workingHours?.trim() ||
    'يومياً من الساعة 8:00 صباحاً وحتى الساعة 12:00 ظهراً';

  const rawHeaderTitle = settings.headerTitle?.trim() || '';
  const headerTitle =
    !rawHeaderTitle || rawHeaderTitle === 'مكتب النائب علا الناشي'
      ? officeName
      : rawHeaderTitle;

  const rawHeaderSubtitle = settings.headerSubtitle?.trim() || '';
  const headerSubtitle =
    !rawHeaderSubtitle || rawHeaderSubtitle === 'مكتب النائب علا الناشي – متابعة طلبات المواطنين'
      ? 'مكتب النائب علا الناشي في الناصرية – متابعة طلبات المواطنين'
      : rawHeaderSubtitle;

  const card: DigitalInquiryCard = {
    id,
    issuedAt,
    expiresAt,
    officeName,
    officeAddress,
    officeHours,
    citizenName: bundle.citizenName?.trim() || 'المراجع الكريم',
    citizenReferenceId: showReferenceField ? bundle.citizenIds[0] || undefined : undefined,
    totalRequests: items.length,
    items,
    closingMessage:
      settings.closingMessage?.trim() ||
      'نؤكد لكم حرص مكتب النائب علا الناشي في الناصرية على متابعة معاملتكم بكل اهتمام وأمانة، ونسعد دائماً بخدمتكم واستقبالكم في مقر المكتب.',
    theme: settings.theme,
    primaryColor: settings.primaryColor,
    secondaryColor: settings.secondaryColor,
    headerTitle,
    headerSubtitle,
    showCitizenName,
    citizenNameLabel,
    showOfficeFooter: settings.showOfficeFooter,
  };

  store.set(card.id, card);
  persistCardsStore(store);

  return card;
}

/**
 * Renders the WhatsApp image caption using the admin-configured template and
 * strictly citizen-safe allowed fields ONLY. Never exposes internal/staff columns
 * or broken /card links (the PNG card image is attached directly in WhatsApp).
 */
export function renderWhatsAppCardReply(
  bundle: CitizenLookupBundle,
  card: DigitalInquiryCard,
  config: AppConfig
): string {
  const settings = config.cardSettings;
  const primaryItem = card.items[0];

  const detailsBlocks: string[] = card.items.map((item, idx) => {
    const heading =
      card.items.length > 1
        ? `${idx + 1}. ${item.categoryLabel}:`
        : `${item.categoryLabel}:`;
    const rows = item.publicDetails.map((d) => `• ${d.label}: ${d.value}`);
    return [heading, ...rows].join('\n');
  });

  const referenceSummary =
    primaryItem?.referenceNumber && primaryItem?.referenceDate
      ? `${primaryItem.referenceNumber} بتاريخ ${primaryItem.referenceDate}`
      : primaryItem?.referenceNumber ||
        primaryItem?.referenceDate ||
        card.citizenReferenceId ||
        'غير محدد';

  const replacements: Record<string, string> = {
    '{name}': card.citizenName,
    '{type}': primaryItem?.title || primaryItem?.categoryLabel || 'طلب مسجل',
    '{ministry}': primaryItem?.ministryOrPlace || 'غير محددة',
    '{reference}': referenceSummary,
    '{status}': primaryItem?.status || 'قيد المتابعة',
    '{receipt_status}': primaryItem?.secondaryStatus || 'غير محدد',
    '{count}': String(bundle.totalRequests),
    '{details}': detailsBlocks.join('\n\n'),
    '{closing}': card.closingMessage,
    '{card_url}': '',
  };

  let rendered = settings.whatsappTemplate.replace(/^.*البطاقة الرقمية التفاعلية لطلبك.*$/gm, '');
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.split(token).join(value);
  }

  return rendered.replace(/\n{3,}/g, '\n\n').trim();
}

export function getDigitalCardById(rawId: string): DigitalInquiryCard | null {
  const id = rawId.trim();
  if (!CARD_ID_REGEX.test(id)) {
    return null;
  }

  const store = loadCardsStore();
  const card = store.get(id);
  if (!card) {
    return null;
  }

  const exp = Date.parse(card.expiresAt);
  if (Number.isFinite(exp) && exp <= Date.now()) {
    store.delete(id);
    persistCardsStore(store);
    return null;
  }

  return card;
}
