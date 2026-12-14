import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  changeAdminPassword,
  checkLoginRateLimit,
  checkResetRateLimit,
  claimFirstRunAdminPassword,
  clearPendingResetChallenge,
  createPasswordResetChallenge,
  getConfig,
  getMaskedRecoveryEmail,
  getRecoveryEmail,
  isEnvAdminPasswordSet,
  isValidEmail,
  issueAdminToken,
  needsFirstRunAdminSetup,
  resetLoginRateLimit,
  updateConfig,
  updateRecoveryEmail,
  validateGoogleSheetsConfig,
  verifyAdminPassword,
  verifyAdminToken,
  verifyResetCodeAndUpdatePassword,
} from './server/configStore.ts';
import { getDigitalCardById, rememberPublicBaseUrl } from './server/digitalCardStore.ts';
import { generateReceptionistReply } from './server/geminiReceptionist.ts';
import {
  getConfiguredGmailUser,
  isGmailConfigured,
  sendGmailTestEmail,
  sendPasswordResetCodeEmail,
} from './server/gmailMailer.ts';
import {
  clearSheetsCache,
  getSheetsIndexStatus,
  startBackgroundSheetsSync,
  syncSheetsIndexNow,
  testGoogleSheetsLookup,
} from './server/googleSheetsLookup.ts';
import type { AppConfig, GoogleSheetsConfig } from './server/types.ts';
import { whatsappBot } from './server/whatsappBot.ts';

const isProduction = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT || 3000);

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0]!.trim();
  }
  return req.ip || 'unknown';
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const token =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : undefined;

  if (!verifyAdminToken(token)) {
    res.status(401).json({ error: 'غير مصرح. يرجى تسجيل الدخول للوحة التحكم.' });
    return;
  }
  next();
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  // Capture live public origin automatically when APP_URL env is not explicitly set
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const host = req.get('host');
    if (host) {
      const forwardedProto = req.headers['x-forwarded-proto'];
      const proto =
        typeof forwardedProto === 'string' && forwardedProto.trim().length > 0
          ? forwardedProto.split(',')[0]!.trim()
          : req.protocol || 'https';
      rememberPublicBaseUrl(`${proto}://${host}`);
    }
    next();
  });

  // Public health check endpoints for Hugging Face Spaces, Render, Koyeb, and 24/7 uptime monitors
  app.get('/health', (_req: Request, res: Response) => {
    const botStatus = whatsappBot.getStatus();
    res.status(200).json({
      ok: true,
      status: 'alive',
      service: 'ona-whatsapp-bot',
      whatsapp: botStatus.connectionState,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  // Public read-only endpoint for verified Digital Inquiry Cards (protected by unguessable 96-bit token)
  app.get('/api/cards/:id', (req: Request, res: Response) => {
    const cardId = typeof req.params.id === 'string' ? req.params.id : '';
    const card = getDigitalCardById(cardId);
    if (!card) {
      res.status(404).json({
        error: 'عذراً، رابط البطاقة الرقمية غير صالح أو انتهت صلاحيته. يرجى إعادة الاستعلام عبر واتساب المكتب.',
      });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ card });
  });

  // Public auth state check (returns safe booleans and masked recovery email hint only)
  app.get('/api/auth/state', (_req: Request, res: Response) => {
    res.json({
      needsSetup: needsFirstRunAdminSetup(),
      gmailConfigured: isGmailConfigured(),
      hasRecoveryEmail: Boolean(getRecoveryEmail()),
      maskedRecoveryEmail: getMaskedRecoveryEmail(),
      envPasswordActive: isEnvAdminPasswordSet(),
    });
  });

  // One-time first-run password + optional Gmail recovery email setup
  app.post('/api/auth/setup', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح. يرجى المحاولة بعد ${rate.retryAfterSec ?? 60} ثانية.`,
      });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const recoveryEmail =
      typeof req.body?.recoveryEmail === 'string' ? req.body.recoveryEmail : undefined;
    const result = claimFirstRunAdminPassword(password, recoveryEmail);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }

    resetLoginRateLimit(ip);
    const session = issueAdminToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // Admin login verified strictly on the server
  app.post('/api/auth/login', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد محاولات الدخول. يرجى المحاولة بعد ${rate.retryAfterSec ?? 60} ثانية.`,
      });
      return;
    }

    if (needsFirstRunAdminSetup()) {
      res.status(400).json({ error: 'يرجى تعيين كلمة مرور الإدارة أولاً.' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyAdminPassword(password)) {
      res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
      return;
    }

    resetLoginRateLimit(ip);
    const session = issueAdminToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // Forgot Password Step 1: Send single-use 6-digit recovery code to the linked Gmail address
  app.post('/api/auth/forgot', async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rate = checkResetRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد طلبات الاستعادة. يرجى المحاولة بعد ${rate.retryAfterSec ?? 60} ثانية.`,
      });
      return;
    }

    if (!isGmailConfigured()) {
      res.status(503).json({
        error:
          'خدمة إرسال بريد Gmail غير مضبوطة على الخادم بعد. يرجى إضافة GMAIL_USER و GMAIL_APP_PASSWORD في إعدادات الأسرار (Settings > Secrets).',
      });
      return;
    }

    const email = typeof req.body?.email === 'string' ? req.body.email : '';
    const challenge = createPasswordResetChallenge(email);
    if (!challenge.ok || !challenge.code || !challenge.toEmail) {
      res.status(400).json({ error: challenge.error || 'تعذر التحقق من البريد الإلكتروني.' });
      return;
    }

    try {
      const officeName = getConfig().officeInfo.officeName;
      await sendPasswordResetCodeEmail({
        toEmail: challenge.toEmail,
        code: challenge.code,
        officeName,
      });

      res.json({
        ok: true,
        message: 'تم إرسال رمز التحقق المكون من 6 أرقام إلى بريد Gmail المرتبط. يرجى فحص بريدك الوارد.',
      });
    } catch (err) {
      clearPendingResetChallenge();
      res.status(502).json({
        error:
          err instanceof Error
            ? `تعذر إرسال الرسالة عبر Gmail: ${err.message}`
            : 'تعذر إرسال رسالة الاستعادة عبر Gmail حالياً.',
      });
    }
  });

  // Forgot Password Step 2: Verify 6-digit Gmail code, update password, and unlock session
  app.post('/api/auth/reset', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح. يرجى المحاولة بعد ${rate.retryAfterSec ?? 60} ثانية.`,
      });
      return;
    }

    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const result = verifyResetCodeAndUpdatePassword(code, newPassword);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }

    resetLoginRateLimit(ip);
    const session = issueAdminToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // --- Protected Admin Endpoints ---

  app.get('/api/security', requireAdmin, (_req: Request, res: Response) => {
    res.json({
      recoveryEmail: getRecoveryEmail() ?? '',
      gmailConfigured: isGmailConfigured(),
      configuredSenderEmail: getConfiguredGmailUser(),
      envPasswordActive: isEnvAdminPasswordSet(),
    });
  });

  app.put('/api/security/email', requireAdmin, (req: Request, res: Response) => {
    const email = typeof req.body?.email === 'string' ? req.body.email : '';
    const result = updateRecoveryEmail(email);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({
      recoveryEmail: result.email,
      message: 'تم حفظ وربط بريد Gmail للاسترداد بنجاح.',
    });
  });

  app.post('/api/security/test-email', requireAdmin, async (req: Request, res: Response) => {
    if (!isGmailConfigured()) {
      res.status(400).json({
        error:
          'يرجى إضافة GMAIL_USER و GMAIL_APP_PASSWORD في إعدادات الخادم (Settings > Secrets) أولاً لتفعيل الإرسال عبر Gmail.',
      });
      return;
    }

    const targetEmail =
      typeof req.body?.email === 'string' && req.body.email.trim().length > 0
        ? req.body.email.trim().toLowerCase()
        : getRecoveryEmail();

    if (!targetEmail || !isValidEmail(targetEmail)) {
      res.status(400).json({ error: 'يرجى إدخال بريد Gmail صحيح للاسترداد أولاً.' });
      return;
    }

    try {
      await sendGmailTestEmail({
        toEmail: targetEmail,
        officeName: getConfig().officeInfo.officeName,
      });
      res.json({
        ok: true,
        message: `تم إرسال رسالة اختبار بنجاح إلى ${targetEmail}.`,
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? `فشل الإرسال عبر Gmail: ${err.message}`
            : 'تعذر إرسال رسالة الاختبار عبر Gmail.',
      });
    }
  });

  app.post('/api/security/change-password', requireAdmin, (req: Request, res: Response) => {
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const result = changeAdminPassword(currentPassword, newPassword);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      message: 'تم تحديث كلمة مرور الإدارة بنجاح.',
    });
  });

  app.get('/api/dashboard', requireAdmin, (_req: Request, res: Response) => {
    res.json({
      config: getConfig(),
      status: whatsappBot.getStatus(),
      activity: whatsappBot.getActivityLogs(),
    });
  });

  app.get('/api/whatsapp/status', requireAdmin, (_req: Request, res: Response) => {
    res.json({
      botEnabled: getConfig().botEnabled,
      status: whatsappBot.getStatus(),
      activity: whatsappBot.getActivityLogs(),
    });
  });

  app.post('/api/bot/toggle', requireAdmin, (req: Request, res: Response) => {
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'قيمة التشغيل غير صالحة.' });
      return;
    }
    const updated = updateConfig({ botEnabled: req.body.enabled });
    res.json({ config: updated });
  });

  app.post('/api/bot/live-test-mode', requireAdmin, (req: Request, res: Response) => {
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'قيمة وضع الاختبار المباشر غير صالحة.' });
      return;
    }
    const updated = updateConfig({ liveTestMode: req.body.enabled });
    if (req.body.enabled) {
      whatsappBot.resumeAllPausedChats();
    }
    res.json({ config: updated, status: whatsappBot.getStatus() });
  });

  app.post('/api/bot/voice-replies', requireAdmin, (req: Request, res: Response) => {
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'قيمة تفعيل الرسائل الصوتية غير صالحة.' });
      return;
    }
    const updated = updateConfig({ voiceRepliesEnabled: req.body.enabled });
    res.json({ config: updated });
  });

  app.post('/api/whatsapp/connect', requireAdmin, async (_req: Request, res: Response) => {
    await whatsappBot.connect();
    res.json({ status: whatsappBot.getStatus() });
  });

  app.post('/api/whatsapp/disconnect', requireAdmin, async (req: Request, res: Response) => {
    const regenerateQr = req.body?.regenerateQr !== false;
    await whatsappBot.disconnectAndReset(regenerateQr);
    res.json({ status: whatsappBot.getStatus() });
  });

  app.post('/api/whatsapp/resume-chat', requireAdmin, (req: Request, res: Response) => {
    const jid = typeof req.body?.jid === 'string' ? req.body.jid.trim() : '';
    if (!jid) {
      res.status(400).json({ error: 'معرّف المحادثة غير صالح.' });
      return;
    }
    const resumed = whatsappBot.resumePausedChat(jid);
    res.json({ resumed, status: whatsappBot.getStatus() });
  });

  app.post('/api/whatsapp/resume-all', requireAdmin, (_req: Request, res: Response) => {
    const clearedCount = whatsappBot.resumeAllPausedChats();
    res.json({ clearedCount, status: whatsappBot.getStatus() });
  });

  app.put('/api/config', requireAdmin, (req: Request, res: Response) => {
    const body = req.body as Partial<AppConfig> | undefined;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'بيانات الإعدادات غير صالحة.' });
      return;
    }

    if (body.googleSheets) {
      const validationError = validateGoogleSheetsConfig(body.googleSheets);
      if (validationError) {
        res.status(400).json({ error: validationError });
        return;
      }
      clearSheetsCache();
    }

    const updated = updateConfig({
      botEnabled: typeof body.botEnabled === 'boolean' ? body.botEnabled : undefined,
      liveTestMode: typeof body.liveTestMode === 'boolean' ? body.liveTestMode : undefined,
      voiceRepliesEnabled:
        typeof body.voiceRepliesEnabled === 'boolean' ? body.voiceRepliesEnabled : undefined,
      manualPauseSeconds:
        typeof body.manualPauseSeconds === 'number' ? body.manualPauseSeconds : undefined,
      officeInfo: body.officeInfo,
      customInstructions:
        typeof body.customInstructions === 'string' ? body.customInstructions : undefined,
      directives: Array.isArray(body.directives) ? body.directives : undefined,
      googleSheets: body.googleSheets,
      cardSettings:
        body.cardSettings && typeof body.cardSettings === 'object'
          ? body.cardSettings
          : undefined,
    });

    if (body.liveTestMode === true) {
      whatsappBot.resumeAllPausedChats();
    }

    res.json({ config: updated });
  });

  app.post('/api/sheets/test', requireAdmin, async (req: Request, res: Response) => {
    const sheetsConfig = (req.body?.config ?? getConfig().googleSheets) as GoogleSheetsConfig;
    const validationError = validateGoogleSheetsConfig(sheetsConfig);
    if (validationError) {
      res.status(400).json({ ok: false, message: validationError });
      return;
    }

    const queryName = typeof req.body?.queryName === 'string' ? req.body.queryName : undefined;
    const queryPhone = typeof req.body?.queryPhone === 'string' ? req.body.queryPhone : undefined;
    const queryCitizenId =
      typeof req.body?.queryCitizenId === 'string' ? req.body.queryCitizenId : undefined;

    const result = await testGoogleSheetsLookup({
      config: sheetsConfig,
      queryName,
      queryPhone,
      queryCitizenId,
    });

    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/sheets/refresh', requireAdmin, async (_req: Request, res: Response) => {
    await syncSheetsIndexNow();
    const sheetsIndex = getSheetsIndexStatus();
    res.json({
      ok: !sheetsIndex.lastSyncError || sheetsIndex.totalRowsIndexed > 0,
      message: `تم تحديث الفهرس في الذاكرة بنجاح (${sheetsIndex.totalRowsIndexed} سجل جاهز للبحث الفوري).`,
      sheetsIndex,
    });
  });

  app.post('/api/bot/simulate', requireAdmin, async (req: Request, res: Response) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : undefined;

    if (!message) {
      res.status(400).json({ error: 'يرجى كتابة رسالة تجريبية للاختبار.' });
      return;
    }

    try {
      const result = await generateReceptionistReply({
        chatId: 'admin-simulator',
        senderPhone: phone,
        messageText: message,
        useMemory: false,
      });
      const { cardImageBuffer, ...rest } = result;
      res.json({
        ...rest,
        cardImageDataUrl:
          cardImageBuffer && cardImageBuffer.length > 0
            ? `data:image/png;base64,${cardImageBuffer.toString('base64')}`
            : undefined,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر إجراء المحاكاة في الوقت الحالي.',
      });
    }
  });

  // Serve Vite dev middleware in development, or compiled dist/ in production
  const distDir = path.resolve(process.cwd(), 'dist');
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    app.get('/', (_req: Request, res: Response) => {
      res
        .status(200)
        .type('html')
        .send(
          '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>مكتب النائب علا الناشي</title><body style="font-family:sans-serif;padding:2rem;text-align:center"><h1>بوت واتساب مكتب النائب علا الناشي يعمل بنجاح</h1><p>الخدمة نشطة — مسار الفحص: <a href="/health">/health</a></p></body></html>'
        );
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Office server listening on http://0.0.0.0:${PORT}`);

    // Preload and index all Google Sheets in RAM immediately and sync every 3 minutes
    startBackgroundSheetsSync();

    // Auto-resume existing WhatsApp session on server boot for continuous Render/Koyeb hosting
    if (whatsappBot.hasExistingSession()) {
      void whatsappBot.connect();
    }
  });
}

void startServer();
