import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, GlobalFonts, type SKRSContext2D } from '@napi-rs/canvas';
import type { DigitalInquiryCard } from './types.ts';

const FONT_FAMILY = 'IBMPlexSansArabic';
let fontsRegistered = false;

function ensureArabicFontsRegistered(): void {
  if (fontsRegistered) return;
  fontsRegistered = true;

  const fontsDir = path.resolve(process.cwd(), 'server', 'assets', 'fonts');
  const regularPath = path.join(fontsDir, 'IBMPlexSansArabic-Regular.ttf');
  const boldPath = path.join(fontsDir, 'IBMPlexSansArabic-Bold.ttf');

  try {
    if (fs.existsSync(regularPath)) {
      GlobalFonts.registerFromPath(regularPath, FONT_FAMILY);
    }
    if (fs.existsSync(boldPath)) {
      GlobalFonts.registerFromPath(boldPath, FONT_FAMILY);
    }
  } catch {
    // Fall back gracefully if font registration fails
  }
}

function sanitizeHexColor(hex: string | undefined, fallback: string): string {
  if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex.trim())) {
    return hex.trim().toLowerCase();
  }
  return fallback;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = sanitizeHexColor(hex, '#064e3b').slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function mixHexColors(hexA: string, hexB: string, ratioB: number): string {
  const a = sanitizeHexColor(hexA, '#064e3b').slice(1);
  const b = sanitizeHexColor(hexB, '#0f172a').slice(1);
  const r = Math.round(
    parseInt(a.slice(0, 2), 16) * (1 - ratioB) + parseInt(b.slice(0, 2), 16) * ratioB
  );
  const g = Math.round(
    parseInt(a.slice(2, 4), 16) * (1 - ratioB) + parseInt(b.slice(2, 4), 16) * ratioB
  );
  const bl = Math.round(
    parseInt(a.slice(4, 6), 16) * (1 - ratioB) + parseInt(b.slice(4, 6), 16) * ratioB
  );
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl
    .toString(16)
    .padStart(2, '0')}`;
}

function isLightHexColor(hex: string): boolean {
  const clean = sanitizeHexColor(hex, '#064e3b').slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.68;
}

function formatArabicDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('ar-IQ', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

function wrapRtlLines(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return ['—'];

  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
      }
      if (ctx.measureText(word).width > maxWidth) {
        let slice = '';
        for (const ch of word) {
          const next = slice + ch;
          if (ctx.measureText(next).width > maxWidth && slice) {
            lines.push(slice);
            slice = ch;
          } else {
            slice = next;
          }
        }
        current = slice;
      } else {
        current = word;
      }
    }
  }

  if (current) {
    lines.push(current);
  }

  return lines.length > 0 ? lines : ['—'];
}

function drawRoundedRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

interface MeasuredRow {
  label: string;
  valueLines: string[];
  rowHeight: number;
}

interface MeasuredItemBlock {
  categoryLabel: string;
  titleLines: string[];
  rows: MeasuredRow[];
  blockHeight: number;
}

/**
 * Lightweight, 512MB-RAM-safe server-side PNG generator for the citizen Digital Inquiry Card.
 * Renders crisp Arabic RTL typography with bundled IBM Plex Sans Arabic and strictly honors
 * all dashboard customization settings (theme, colors, headers, visible/ordered fields, footer).
 */
export function renderDigitalCardPngBuffer(card: DigitalInquiryCard): Buffer {
  ensureArabicFontsRegistered();

  const theme = card.theme ?? 'classic';
  const primaryColor = sanitizeHexColor(card.primaryColor, '#064e3b');
  const secondaryColor = sanitizeHexColor(card.secondaryColor, '#b45309');
  const primaryLightText = !isLightHexColor(primaryColor);

  const headerTitle = card.headerTitle?.trim() || card.officeName || 'مكتب النائب علا الناشي';
  const headerSubtitle =
    card.headerSubtitle?.trim() || 'مكتب النائب علا الناشي – متابعة طلبات المواطنين';
  const showCitizenName = card.showCitizenName !== false;
  const citizenNameLabel = card.citizenNameLabel || 'اسم مقدم الطلب';
  const showOfficeFooter = card.showOfficeFooter !== false;

  // Compact 920px width keeps peak canvas memory low (<15MB) while looking razor-sharp on WhatsApp mobile & desktop
  const width = 920;
  const outerPad = 32;
  const cardX = outerPad;
  const cardW = width - outerPad * 2; // 856px
  const innerPadX = theme === 'compact' ? 34 : 40;
  const contentW = cardW - innerPadX * 2; // 776px

  const measureCanvas = createCanvas(width, 64);
  const mctx = measureCanvas.getContext('2d');
  mctx.direction = 'rtl';

  const headerH = theme === 'compact' ? 124 : 154;
  const citizenBandH = showCitizenName ? (theme === 'compact' ? 84 : 102) : 0;

  const labelColW = 200;
  const valueColW = contentW - labelColW - 52;
  const measuredBlocks: MeasuredItemBlock[] = [];

  for (const item of card.items.slice(0, 6)) {
    mctx.font = `bold ${theme === 'compact' ? 18 : 20}px ${FONT_FAMILY}`;
    const titleLines = wrapRtlLines(mctx, item.title || item.categoryLabel, contentW - 44);

    const rows: MeasuredRow[] = [];
    mctx.font = `bold ${theme === 'compact' ? 15 : 16}px ${FONT_FAMILY}`;
    for (const detail of item.publicDetails) {
      const valueLines = wrapRtlLines(mctx, detail.value || '—', valueColW);
      const rowHeight = Math.max(
        theme === 'compact' ? 38 : 44,
        valueLines.length * (theme === 'compact' ? 23 : 26) + 18
      );
      rows.push({
        label: detail.label,
        valueLines,
        rowHeight,
      });
    }

    const headerPartH =
      (theme === 'compact' ? 18 : 22) +
      22 +
      titleLines.length * (theme === 'compact' ? 26 : 30) +
      12;
    const rowsTotalH = rows.reduce((sum, r) => sum + r.rowHeight, 0);
    const blockHeight = headerPartH + rowsTotalH + 10;

    measuredBlocks.push({
      categoryLabel: item.categoryLabel,
      titleLines,
      rows,
      blockHeight,
    });
  }

  mctx.font = `normal 16px ${FONT_FAMILY}`;
  const closingLines = wrapRtlLines(mctx, card.closingMessage, contentW - 48);
  const closingBoxH = closingLines.length * 28 + 38;

  let addressLines: string[] = [];
  let hoursLines: string[] = [];
  let footerH = 0;
  if (showOfficeFooter) {
    mctx.font = `normal 15px ${FONT_FAMILY}`;
    addressLines = wrapRtlLines(mctx, `العنوان: ${card.officeAddress}`, contentW - 16);
    hoursLines = wrapRtlLines(mctx, `أوقات الدوام: ${card.officeHours}`, contentW - 16);
    footerH = 28 + addressLines.length * 24 + hoursLines.length * 24 + 28;
  }

  const blocksGap = theme === 'compact' ? 16 : 22;
  const blocksTotalH =
    measuredBlocks.reduce((sum, b) => sum + b.blockHeight, 0) +
    Math.max(0, measuredBlocks.length - 1) * blocksGap;

  const sectionPad = theme === 'compact' ? 22 : 28;
  const cardH =
    headerH +
    citizenBandH +
    sectionPad +
    blocksTotalH +
    sectionPad +
    closingBoxH +
    (showOfficeFooter ? 24 + footerH : 28);

  // Hard height safety cap (2600px) so pathological multi-item cards never spike RAM on 512MB hosts
  const height = Math.min(2600, cardH + outerPad * 2);

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.direction = 'rtl';
  ctx.textBaseline = 'top';

  const cardRadius = theme === 'modern' ? 22 : theme === 'compact' ? 12 : 16;

  // Outer soft canvas backdrop
  ctx.fillStyle = theme === 'modern' ? mixHexColors(primaryColor, '#f8fafc', 0.93) : '#f1f5f9';
  ctx.fillRect(0, 0, width, height);

  // Card white surface
  drawRoundedRect(ctx, cardX, outerPad, cardW, Math.min(cardH, height - outerPad * 2), cardRadius);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  // Clip inside card
  ctx.save();
  drawRoundedRect(ctx, cardX, outerPad, cardW, Math.min(cardH, height - outerPad * 2), cardRadius);
  ctx.clip();

  const rightX = cardX + cardW - innerPadX;
  const leftX = cardX + innerPadX;
  let y = outerPad;
  const issuedDateText = formatArabicDate(card.issuedAt);

  // 1. Themed Masthead
  if (theme === 'compact') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(cardX, y, cardW, headerH);

    ctx.fillStyle = primaryColor;
    ctx.fillRect(cardX, y, cardW, 7);
    ctx.fillStyle = secondaryColor;
    ctx.fillRect(cardX, y, Math.round(cardW * 0.26), 7);

    ctx.textAlign = 'right';
    ctx.fillStyle = primaryColor;
    ctx.font = `bold 14px ${FONT_FAMILY}`;
    ctx.fillText(headerSubtitle, rightX, y + 24);

    ctx.fillStyle = '#0f172a';
    ctx.font = `bold 26px ${FONT_FAMILY}`;
    ctx.fillText(headerTitle, rightX, y + 48);

    ctx.fillStyle = '#64748b';
    ctx.font = `normal 14px ${FONT_FAMILY}`;
    ctx.fillText(`تاريخ الإصدار: ${issuedDateText}`, rightX, y + 88);

    if (card.citizenReferenceId) {
      ctx.textAlign = 'left';
      ctx.fillStyle = primaryColor;
      ctx.font = `bold 15px ${FONT_FAMILY}`;
      ctx.fillText(card.citizenReferenceId, leftX, y + 88);
      ctx.textAlign = 'right';
    }

    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cardX, y + headerH);
    ctx.lineTo(cardX + cardW, y + headerH);
    ctx.stroke();
  } else {
    if (theme === 'modern') {
      const grad = ctx.createLinearGradient(cardX + cardW, y, cardX, y + headerH);
      grad.addColorStop(0, primaryColor);
      grad.addColorStop(1, mixHexColors(primaryColor, secondaryColor, 0.35));
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = primaryColor;
    }
    ctx.fillRect(cardX, y, cardW, headerH);

    ctx.fillStyle = secondaryColor;
    ctx.fillRect(cardX, y + headerH - 4, cardW, 4);

    ctx.textAlign = 'right';
    ctx.fillStyle = primaryLightText ? 'rgba(255,255,255,0.85)' : 'rgba(15,23,42,0.75)';
    ctx.font = `bold 14px ${FONT_FAMILY}`;
    ctx.fillText(headerSubtitle, rightX, y + 28);

    ctx.fillStyle = primaryLightText ? '#ffffff' : '#0f172a';
    ctx.font = `bold 29px ${FONT_FAMILY}`;
    ctx.fillText(headerTitle, rightX, y + 58);

    ctx.fillStyle = primaryLightText ? 'rgba(255,255,255,0.86)' : 'rgba(15,23,42,0.76)';
    ctx.font = `normal 14px ${FONT_FAMILY}`;
    ctx.fillText(`تاريخ الإصدار: ${issuedDateText}`, rightX, y + 112);

    if (card.citizenReferenceId) {
      ctx.textAlign = 'left';
      ctx.fillStyle = primaryLightText ? '#ffffff' : '#0f172a';
      ctx.font = `bold 15px ${FONT_FAMILY}`;
      ctx.fillText(card.citizenReferenceId, leftX, y + 112);
      ctx.textAlign = 'right';
    }
  }

  y += headerH;

  // 2. Citizen Identity Band
  if (showCitizenName) {
    ctx.fillStyle = theme === 'modern' ? hexToRgba(primaryColor, 0.04) : '#f8fafc';
    ctx.fillRect(cardX, y, cardW, citizenBandH);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#64748b';
    ctx.font = `normal 13px ${FONT_FAMILY}`;
    ctx.fillText(citizenNameLabel, rightX, y + (theme === 'compact' ? 16 : 20));

    ctx.fillStyle = '#0f172a';
    ctx.font = `bold ${theme === 'compact' ? 21 : 24}px ${FONT_FAMILY}`;
    ctx.fillText(card.citizenName, rightX, y + (theme === 'compact' ? 38 : 44));

    const reqWord = card.totalRequests === 1 ? 'طلب مسجّل' : 'طلبات مسجّلة';
    ctx.textAlign = 'left';
    ctx.fillStyle = primaryColor;
    ctx.font = `bold 15px ${FONT_FAMILY}`;
    ctx.fillText(`${card.totalRequests} ${reqWord}`, leftX, y + (theme === 'compact' ? 40 : 48));
    ctx.textAlign = 'right';

    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cardX, y + citizenBandH);
    ctx.lineTo(cardX + cardW, y + citizenBandH);
    ctx.stroke();

    y += citizenBandH;
  }

  y += sectionPad;

  // 3. Allowed Citizen-Only Request Blocks
  for (let idx = 0; idx < measuredBlocks.length; idx += 1) {
    const block = measuredBlocks[idx]!;
    const boxX = leftX;
    const boxW = contentW;

    drawRoundedRect(ctx, boxX, y, boxW, block.blockHeight, theme === 'modern' ? 16 : 12);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = theme === 'modern' ? hexToRgba(primaryColor, 0.24) : '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.stroke();

    let by = y + (theme === 'compact' ? 16 : 20);

    ctx.textAlign = 'right';
    ctx.fillStyle = primaryColor;
    ctx.font = `bold 13px ${FONT_FAMILY}`;
    const numPrefix = measuredBlocks.length > 1 ? `(${idx + 1}) ` : '';
    ctx.fillText(`${numPrefix}${block.categoryLabel}`, boxX + boxW - 22, by);
    by += 22;

    ctx.fillStyle = '#0f172a';
    ctx.font = `bold ${theme === 'compact' ? 18 : 20}px ${FONT_FAMILY}`;
    for (const line of block.titleLines) {
      ctx.fillText(line, boxX + boxW - 22, by);
      by += theme === 'compact' ? 26 : 30;
    }

    by += 10;

    for (const row of block.rows) {
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(boxX + 18, by);
      ctx.lineTo(boxX + boxW - 18, by);
      ctx.stroke();

      ctx.textAlign = 'right';
      ctx.fillStyle = '#475569';
      ctx.font = `normal ${theme === 'compact' ? 14 : 15}px ${FONT_FAMILY}`;
      ctx.fillText(row.label, boxX + boxW - 22, by + 10);

      ctx.fillStyle = '#0f172a';
      ctx.font = `bold ${theme === 'compact' ? 15 : 16}px ${FONT_FAMILY}`;
      let vy = by + 9;
      for (const vLine of row.valueLines) {
        ctx.fillText(vLine, boxX + boxW - 22 - labelColW - 12, vy);
        vy += theme === 'compact' ? 23 : 26;
      }

      by += row.rowHeight;
    }

    y += block.blockHeight + blocksGap;
  }

  if (measuredBlocks.length > 0) {
    y -= blocksGap;
  }
  y += sectionPad;

  // 4. Warm Closing Message
  drawRoundedRect(ctx, leftX, y, contentW, closingBoxH, theme === 'modern' ? 16 : 12);
  ctx.fillStyle = hexToRgba(primaryColor, 0.06);
  ctx.fill();
  ctx.strokeStyle = hexToRgba(primaryColor, 0.24);
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'right';
  ctx.fillStyle = mixHexColors(primaryColor, '#0f172a', 0.35);
  ctx.font = `normal 16px ${FONT_FAMILY}`;
  let cy = y + 19;
  for (const line of closingLines) {
    ctx.fillText(line, leftX + contentW - 24, cy);
    cy += 28;
  }

  y += closingBoxH;

  // 5. Official Office Footer
  if (showOfficeFooter) {
    y += 24;
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(cardX, y, cardW, footerH);

    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cardX, y);
    ctx.lineTo(cardX + cardW, y);
    ctx.stroke();

    let fy = y + 22;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#334155';
    ctx.font = `bold 15px ${FONT_FAMILY}`;
    for (const line of addressLines) {
      ctx.fillText(line, rightX, fy);
      fy += 24;
    }

    ctx.fillStyle = '#475569';
    ctx.font = `normal 14px ${FONT_FAMILY}`;
    for (const line of hoursLines) {
      ctx.fillText(line, rightX, fy + 2);
      fy += 24;
    }
  }

  ctx.restore();

  // Outer card crisp hairline border
  drawRoundedRect(ctx, cardX, outerPad, cardW, Math.min(cardH, height - outerPad * 2), cardRadius);
  ctx.strokeStyle = theme === 'modern' ? hexToRgba(primaryColor, 0.22) : '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.stroke();

  return canvas.toBuffer('image/png');
}
