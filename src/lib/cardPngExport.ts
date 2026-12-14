import type { DigitalInquiryCard } from '../types';
import { hexToRgba, isLightHexColor, mixHexColors, sanitizeHexColor } from './cardDefaults';

const FONT_FAMILY = '"IBM Plex Sans Arabic", "Segoe UI", Tahoma, sans-serif';
const MONO_FAMILY = '"IBM Plex Mono", ui-monospace, monospace';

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

function wrapRtlLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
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
  ctx: CanvasRenderingContext2D,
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
 * Renders the Digital Inquiry Card onto a high-resolution (2x Retina) HTML5 Canvas
 * respecting the saved theme (classic / modern / compact), primary & secondary colors,
 * headers, visible fields, and footer toggle, then downloads it as a PNG file.
 */
export async function exportDigitalCardAsPng(card: DigitalInquiryCard): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Proceed even if font readiness rejects
    }
  }

  const theme = card.theme ?? 'classic';
  const primaryColor = sanitizeHexColor(card.primaryColor, '#064e3b');
  const secondaryColor = sanitizeHexColor(card.secondaryColor, '#b45309');
  const primaryLightText = !isLightHexColor(primaryColor);
  const headerTitle = card.headerTitle?.trim() || card.officeName || 'مكتب النائب علا الناشي';
  const headerSubtitle =
    card.headerSubtitle?.trim() || 'بطاقة استعلام رقمية رسمية عن حالة الطلب';
  const showCitizenName = card.showCitizenName !== false;
  const citizenNameLabel = card.citizenNameLabel || 'اسم مقدم الطلب';
  const showOfficeFooter = card.showOfficeFooter !== false;

  const logicalWidth = 1040;
  const outerPad = 40;
  const cardX = outerPad;
  const cardW = logicalWidth - outerPad * 2;
  const innerPadX = theme === 'compact' ? 40 : 48;
  const contentW = cardW - innerPadX * 2;

  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = logicalWidth;
  measureCanvas.height = 100;
  const mctx = measureCanvas.getContext('2d');
  if (!mctx) {
    throw new Error('تعذر تهيئة أداة حفظ الصورة في المتصفح.');
  }
  mctx.direction = 'rtl';

  const headerH = theme === 'compact' ? 132 : 168;
  const citizenBandH = showCitizenName ? (theme === 'compact' ? 92 : 112) : 0;

  const labelColW = 220;
  const valueColW = contentW - labelColW - 56;
  const measuredBlocks: MeasuredItemBlock[] = [];

  for (const item of card.items) {
    mctx.font = `700 ${theme === 'compact' ? 19 : 22}px ${FONT_FAMILY}`;
    const titleLines = wrapRtlLines(mctx, item.title || item.categoryLabel, contentW - 48);

    const rows: MeasuredRow[] = [];
    mctx.font = `500 ${theme === 'compact' ? 16 : 18}px ${FONT_FAMILY}`;
    for (const detail of item.publicDetails) {
      const valueLines = wrapRtlLines(mctx, detail.value || '—', valueColW);
      const rowHeight = Math.max(
        theme === 'compact' ? 40 : 46,
        valueLines.length * (theme === 'compact' ? 24 : 28) + 18
      );
      rows.push({
        label: detail.label,
        valueLines,
        rowHeight,
      });
    }

    const headerPartH =
      (theme === 'compact' ? 20 : 26) +
      22 +
      titleLines.length * (theme === 'compact' ? 28 : 32) +
      14;
    const rowsTotalH = rows.reduce((sum, r) => sum + r.rowHeight, 0);
    const blockHeight = headerPartH + rowsTotalH + 12;

    measuredBlocks.push({
      categoryLabel: item.categoryLabel,
      titleLines,
      rows,
      blockHeight,
    });
  }

  mctx.font = `500 18px ${FONT_FAMILY}`;
  const closingLines = wrapRtlLines(mctx, card.closingMessage, contentW - 56);
  const closingBoxH = closingLines.length * 30 + 44;

  let addressLines: string[] = [];
  let hoursLines: string[] = [];
  let footerH = 0;
  if (showOfficeFooter) {
    mctx.font = `400 16px ${FONT_FAMILY}`;
    addressLines = wrapRtlLines(mctx, `العنوان: ${card.officeAddress}`, contentW - 24);
    hoursLines = wrapRtlLines(mctx, `أوقات الدوام: ${card.officeHours}`, contentW - 24);
    footerH = 34 + addressLines.length * 26 + hoursLines.length * 26 + 34;
  }

  const blocksGap = theme === 'compact' ? 16 : 24;
  const blocksTotalH =
    measuredBlocks.reduce((sum, b) => sum + b.blockHeight, 0) +
    Math.max(0, measuredBlocks.length - 1) * blocksGap;

  const sectionPad = theme === 'compact' ? 24 : 32;
  const cardH =
    headerH +
    citizenBandH +
    sectionPad +
    blocksTotalH +
    sectionPad +
    closingBoxH +
    (showOfficeFooter ? 28 + footerH : 32);

  const logicalHeight = cardH + outerPad * 2;
  const scale = 2;

  const canvas = document.createElement('canvas');
  canvas.width = logicalWidth * scale;
  canvas.height = logicalHeight * scale;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('تعذر إنشاء الصورة حالياً.');
  }

  ctx.scale(scale, scale);
  ctx.direction = 'rtl';
  ctx.textBaseline = 'top';

  const cardRadius = theme === 'modern' ? 24 : theme === 'compact' ? 12 : 16;

  // Outer canvas background
  ctx.fillStyle = theme === 'modern' ? mixHexColors(primaryColor, '#f8fafc', 0.94) : '#f1f5f9';
  ctx.fillRect(0, 0, logicalWidth, logicalHeight);

  // Main Card container with soft shadow
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.08)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  drawRoundedRect(ctx, cardX, outerPad, cardW, cardH, cardRadius);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();

  // Clip inside main card
  ctx.save();
  drawRoundedRect(ctx, cardX, outerPad, cardW, cardH, cardRadius);
  ctx.clip();

  const rightX = cardX + cardW - innerPadX;
  const leftX = cardX + innerPadX;
  let y = outerPad;

  // 1. Themed Masthead
  const issuedDateText = formatArabicDate(card.issuedAt);

  if (theme === 'compact') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(cardX, y, cardW, headerH);

    // Crisp top bar in primary + secondary split
    ctx.fillStyle = primaryColor;
    ctx.fillRect(cardX, y, cardW, 7);
    ctx.fillStyle = secondaryColor;
    ctx.fillRect(cardX, y, Math.round(cardW * 0.28), 7);

    ctx.textAlign = 'right';
    ctx.fillStyle = primaryColor;
    ctx.font = `600 14px ${FONT_FAMILY}`;
    ctx.fillText(headerSubtitle, rightX, y + 26);

    ctx.fillStyle = '#0f172a';
    ctx.font = `700 28px ${FONT_FAMILY}`;
    ctx.fillText(headerTitle, rightX, y + 52);

    ctx.fillStyle = '#64748b';
    ctx.font = `400 14px ${FONT_FAMILY}`;
    ctx.fillText(`تاريخ الإصدار: ${issuedDateText}`, rightX, y + 96);

    if (card.citizenReferenceId) {
      ctx.textAlign = 'left';
      ctx.fillStyle = primaryColor;
      ctx.font = `600 15px ${MONO_FAMILY}`;
      ctx.fillText(card.citizenReferenceId, leftX, y + 94);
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

    // Secondary accent rule
    ctx.fillStyle = secondaryColor;
    ctx.fillRect(cardX, y + headerH - 4, cardW, 4);

    ctx.textAlign = 'right';
    ctx.fillStyle = primaryLightText ? 'rgba(255,255,255,0.82)' : 'rgba(15,23,42,0.75)';
    ctx.font = `600 15px ${FONT_FAMILY}`;
    ctx.fillText(headerSubtitle, rightX, y + 34);

    ctx.fillStyle = primaryLightText ? '#ffffff' : '#0f172a';
    ctx.font = `700 32px ${FONT_FAMILY}`;
    ctx.fillText(headerTitle, rightX, y + 66);

    ctx.fillStyle = primaryLightText ? 'rgba(255,255,255,0.85)' : 'rgba(15,23,42,0.75)';
    ctx.font = `400 15px ${FONT_FAMILY}`;
    ctx.fillText(`تاريخ الإصدار: ${issuedDateText}`, rightX, y + 122);

    if (card.citizenReferenceId) {
      ctx.textAlign = 'left';
      ctx.fillStyle = primaryLightText ? '#ffffff' : '#0f172a';
      ctx.font = `600 16px ${MONO_FAMILY}`;
      ctx.fillText(card.citizenReferenceId, leftX, y + 122);
      ctx.textAlign = 'right';
    }
  }

  y += headerH;

  // 2. Citizen Identity Band (if visible)
  if (showCitizenName) {
    ctx.fillStyle = theme === 'modern' ? hexToRgba(primaryColor, 0.04) : '#f8fafc';
    ctx.fillRect(cardX, y, cardW, citizenBandH);

    ctx.fillStyle = '#64748b';
    ctx.font = `500 14px ${FONT_FAMILY}`;
    ctx.fillText(citizenNameLabel, rightX, y + (theme === 'compact' ? 18 : 24));

    ctx.fillStyle = '#0f172a';
    ctx.font = `700 ${theme === 'compact' ? 23 : 26}px ${FONT_FAMILY}`;
    ctx.fillText(card.citizenName, rightX, y + (theme === 'compact' ? 42 : 50));

    const reqWord = card.totalRequests === 1 ? 'طلب مسجّل' : 'طلبات مسجّلة';
    ctx.textAlign = 'left';
    ctx.fillStyle = primaryColor;
    ctx.font = `700 16px ${FONT_FAMILY}`;
    ctx.fillText(`${card.totalRequests} ${reqWord}`, leftX, y + (theme === 'compact' ? 44 : 54));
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

  // 3. Request Detail Blocks
  for (let idx = 0; idx < measuredBlocks.length; idx += 1) {
    const block = measuredBlocks[idx]!;
    const boxX = leftX;
    const boxW = contentW;

    drawRoundedRect(ctx, boxX, y, boxW, block.blockHeight, theme === 'modern' ? 16 : 12);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = theme === 'modern' ? hexToRgba(primaryColor, 0.22) : '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.stroke();

    let by = y + (theme === 'compact' ? 18 : 22);

    ctx.textAlign = 'right';
    ctx.fillStyle = primaryColor;
    ctx.font = `600 14px ${FONT_FAMILY}`;
    const numPrefix = measuredBlocks.length > 1 ? `(${idx + 1}) ` : '';
    ctx.fillText(`${numPrefix}${block.categoryLabel}`, boxX + boxW - 24, by);
    by += 22;

    ctx.fillStyle = '#0f172a';
    ctx.font = `700 ${theme === 'compact' ? 19 : 21}px ${FONT_FAMILY}`;
    for (const line of block.titleLines) {
      ctx.fillText(line, boxX + boxW - 24, by);
      by += theme === 'compact' ? 28 : 32;
    }

    by += 10;

    for (let rIdx = 0; rIdx < block.rows.length; rIdx += 1) {
      const row = block.rows[rIdx]!;

      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(boxX + 20, by);
      ctx.lineTo(boxX + boxW - 20, by);
      ctx.stroke();

      ctx.textAlign = 'right';
      ctx.fillStyle = '#475569';
      ctx.font = `500 ${theme === 'compact' ? 15 : 16}px ${FONT_FAMILY}`;
      ctx.fillText(row.label, boxX + boxW - 24, by + 11);

      ctx.fillStyle = '#0f172a';
      ctx.font = `600 ${theme === 'compact' ? 16 : 17}px ${FONT_FAMILY}`;
      let vy = by + 10;
      for (const vLine of row.valueLines) {
        ctx.fillText(vLine, boxX + boxW - 24 - labelColW - 12, vy);
        vy += theme === 'compact' ? 24 : 28;
      }

      by += row.rowHeight;
    }

    y += block.blockHeight + blocksGap;
  }

  if (measuredBlocks.length > 0) {
    y -= blocksGap;
  }
  y += sectionPad;

  // 4. Warm Closing Statement
  drawRoundedRect(ctx, leftX, y, contentW, closingBoxH, theme === 'modern' ? 16 : 12);
  ctx.fillStyle = hexToRgba(primaryColor, 0.06);
  ctx.fill();
  ctx.strokeStyle = hexToRgba(primaryColor, 0.24);
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'right';
  ctx.fillStyle = mixHexColors(primaryColor, '#0f172a', 0.35);
  ctx.font = `500 18px ${FONT_FAMILY}`;
  let cy = y + 22;
  for (const line of closingLines) {
    ctx.fillText(line, leftX + contentW - 28, cy);
    cy += 30;
  }

  y += closingBoxH;

  // 5. Official Footer (if enabled)
  if (showOfficeFooter) {
    y += 28;
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(cardX, y, cardW, footerH);

    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cardX, y);
    ctx.lineTo(cardX + cardW, y);
    ctx.stroke();

    let fy = y + 26;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#334155';
    ctx.font = `600 16px ${FONT_FAMILY}`;
    for (const line of addressLines) {
      ctx.fillText(line, rightX, fy);
      fy += 26;
    }

    ctx.fillStyle = '#475569';
    ctx.font = `400 15px ${FONT_FAMILY}`;
    for (const line of hoursLines) {
      ctx.fillText(line, rightX, fy + 4);
      fy += 26;
    }
  }

  ctx.restore();

  // Outer card crisp hairline border
  drawRoundedRect(ctx, cardX, outerPad, cardW, cardH, cardRadius);
  ctx.strokeStyle = theme === 'modern' ? hexToRgba(primaryColor, 0.2) : '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.stroke();

  const dataUrl = canvas.toDataURL('image/png', 1.0);
  const safeName = card.citizenName
    .replace(/[^\u0600-\u06FFa-zA-Z0-9\s_-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 40);

  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = safeName
    ? `بطاقة-طلب-${safeName}.png`
    : 'بطاقة-طلب-مكتب-النائب-علا-الناشي.png';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
