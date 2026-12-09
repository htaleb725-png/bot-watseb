import crypto from 'node:crypto';
import fs from 'node:fs';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { getAuthDir, getConfig, isEnvAdminPasswordSet } from './configStore.ts';
import { generateReceptionistReply, isGeminiConfigured } from './geminiReceptionist.ts';
import { isGmailConfigured } from './gmailMailer.ts';
import { isSupabaseConfigured } from './supabaseLookup.ts';
import type {
  ActivityLogEntry,
  BotRuntimeStatus,
  PausedChatInfo,
  WhatsAppConnectionState,
} from './types.ts';

const logger = pino({ level: 'silent' });
const MAX_ACTIVITY_LOGS = 100;

function isPrivateWhatsAppJid(jid: string | null | undefined): jid is string {
  if (!jid) return false;
  if (jid === 'status@broadcast') return false;
  if (jid.endsWith('@g.us')) return false;
  if (jid.endsWith('@broadcast')) return false;
  if (jid.endsWith('@newsletter')) return false;
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

function extractPhoneFromJid(jid: string): string {
  const beforeAt = jid.split('@')[0] ?? '';
  return beforeAt.split(':')[0]?.replace(/\D/g, '') ?? '';
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return digits || 'غير معروف';
  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
}

function extractMessageText(msg: WAMessage): string {
  const content = msg.message;
  if (!content) return '';

  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  if (content.imageMessage?.caption) return content.imageMessage.caption;
  if (content.videoMessage?.caption) return content.videoMessage.caption;
  if (content.documentMessage?.caption) return content.documentMessage.caption;
  if (content.ephemeralMessage?.message) {
    return extractMessageText({ ...msg, message: content.ephemeralMessage.message });
  }
  if (content.viewOnceMessage?.message) {
    return extractMessageText({ ...msg, message: content.viewOnceMessage.message });
  }
  return '';
}

class WhatsAppBotManager {
  private socket: WASocket | null = null;
  private connectionState: WhatsAppConnectionState = 'disconnected';
  private qrDataUrl: string | null = null;
  private connectedPhone: string | null = null;
  private connectedName: string | null = null;
  private lastError: string | null = null;
  private lastConnectedAt: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isInitializing = false;
  private manualDisconnectRequested = false;

  // Map<chatJid, timestampMsUntilResume>
  private manualPausedChats = new Map<string, number>();

  // Set of message IDs sent by our bot so we distinguish them from manual staff replies
  private botSentMessageIds = new Map<string, number>();

  // Deduplicate incoming message IDs
  private processedMessageIds = new Map<string, number>();

  private activityLog: ActivityLogEntry[] = [];

  private pushLog(entry: Omit<ActivityLogEntry, 'id' | 'timestamp'>): void {
    this.activityLog.unshift({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (this.activityLog.length > MAX_ACTIVITY_LOGS) {
      this.activityLog.length = MAX_ACTIVITY_LOGS;
    }
  }

  private pruneTemporaryMaps(): void {
    const now = Date.now();
    for (const [jid, until] of this.manualPausedChats.entries()) {
      if (until <= now) {
        this.manualPausedChats.delete(jid);
      }
    }
    for (const [id, ts] of this.botSentMessageIds.entries()) {
      if (now - ts > 15 * 60 * 1000) {
        this.botSentMessageIds.delete(id);
      }
    }
    for (const [id, ts] of this.processedMessageIds.entries()) {
      if (now - ts > 15 * 60 * 1000) {
        this.processedMessageIds.delete(id);
      }
    }
  }

  public getStatus(): BotRuntimeStatus {
    this.pruneTemporaryMaps();
    const now = Date.now();
    const pausedChats: PausedChatInfo[] = [];

    for (const [jid, until] of this.manualPausedChats.entries()) {
      const remainingSeconds = Math.max(0, Math.ceil((until - now) / 1000));
      if (remainingSeconds > 0) {
        pausedChats.push({
          jid,
          maskedPhone: maskPhone(extractPhoneFromJid(jid)),
          pausedUntil: until,
          remainingSeconds,
        });
      }
    }

    return {
      connectionState: this.connectionState,
      connectedPhone: this.connectedPhone,
      connectedName: this.connectedName,
      qrDataUrl: this.qrDataUrl,
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
      pausedChats,
      envStatus: {
        geminiConfigured: isGeminiConfigured(),
        supabaseConfigured: isSupabaseConfigured(),
        adminPasswordConfigured: isEnvAdminPasswordSet(),
        gmailConfigured: isGmailConfigured(),
      },
    };
  }

  public getActivityLogs(): ActivityLogEntry[] {
    return [...this.activityLog];
  }

  public resumePausedChat(jid: string): boolean {
    return this.manualPausedChats.delete(jid);
  }

  public hasExistingSession(): boolean {
    const authDir = getAuthDir();
    return fs.existsSync(`${authDir}/creds.json`);
  }

  public async connect(): Promise<void> {
    if (this.isInitializing) {
      return;
    }
    if (this.socket && (this.connectionState === 'connected' || this.connectionState === 'qr_ready')) {
      return;
    }

    this.manualDisconnectRequested = false;
    this.isInitializing = true;
    this.lastError = null;
    this.connectionState = 'connecting';

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      const authDir = getAuthDir();
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      let version: [number, number, number] | undefined;

      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // Fallback to Baileys default bundled version if offline or rate-limited
      }

      const sock = makeWASocket({
        version,
        auth: state,
        logger,
        printQRInTerminal: false,
        browser: ['مكتب النائب علا الناشي', 'Chrome', '128.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
      });

      this.socket = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 320,
              margin: 2,
              color: {
                dark: '#0f172a',
                light: '#ffffff',
              },
            });
            this.connectionState = 'qr_ready';
            this.lastError = null;
          } catch (err) {
            this.lastError = err instanceof Error ? err.message : 'تعذر إنشاء رمز QR.';
          }
        }

        if (connection === 'open') {
          this.connectionState = 'connected';
          this.qrDataUrl = null;
          this.lastError = null;
          this.lastConnectedAt = new Date().toISOString();
          const meId = sock.user?.id ?? '';
          this.connectedPhone = extractPhoneFromJid(meId) || null;
          this.connectedName = sock.user?.name ?? null;
        }

        if (connection === 'close') {
          const statusCode = (
            lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
          )?.output?.statusCode;

          this.socket = null;
          this.qrDataUrl = null;
          this.connectedPhone = null;
          this.connectedName = null;

          if (this.manualDisconnectRequested) {
            this.connectionState = 'disconnected';
            return;
          }

          const loggedOut = statusCode === DisconnectReason.loggedOut;
          if (loggedOut) {
            this.connectionState = 'logged_out';
            this.lastError = 'تم تسجيل الخروج من جلسة الواتساب. اضغط "فصل الرقم وربط رقم جديد" لتوليد رمز QR جديد.';
            this.clearAuthFolder();
            return;
          }

          this.connectionState = 'disconnected';
          this.lastError = `انقطع الاتصال مؤقتاً (رمز ${statusCode ?? 'غير معروف'})، جاري إعادة المحاولة تلقائياً...`;
          this.scheduleReconnect(5000);
        }
      });

      sock.ev.on('messages.upsert', async (event) => {
        if (event.type !== 'notify' && event.type !== 'append') {
          return;
        }
        for (const msg of event.messages) {
          await this.handleUpsertMessage(msg);
        }
      });
    } catch (err) {
      this.connectionState = 'disconnected';
      this.lastError =
        err instanceof Error ? err.message : 'تعذر بدء اتصال الواتساب في الوقت الحالي.';
    } finally {
      this.isInitializing = false;
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer || this.manualDisconnectRequested) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private clearAuthFolder(): void {
    const authDir = getAuthDir();
    try {
      if (fs.existsSync(authDir)) {
        fs.rmSync(authDir, { recursive: true, force: true });
      }
      fs.mkdirSync(authDir, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  public async disconnectAndReset(regenerateQr = true): Promise<void> {
    this.manualDisconnectRequested = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const activeSocket = this.socket;
    this.socket = null;

    if (activeSocket) {
      try {
        await activeSocket.logout();
      } catch {
        try {
          activeSocket.end(undefined);
        } catch {
          // Ignore close errors
        }
      }
    }

    this.clearAuthFolder();
    this.qrDataUrl = null;
    this.connectedPhone = null;
    this.connectedName = null;
    this.lastError = null;
    this.connectionState = 'disconnected';

    if (regenerateQr) {
      this.manualDisconnectRequested = false;
      await this.connect();
    }
  }

  private async handleUpsertMessage(msg: WAMessage): Promise<void> {
    this.pruneTemporaryMaps();
    const jid = msg.key.remoteJid;
    const msgId = msg.key.id;

    // Strictly private chats only — ignore groups, channels, broadcasts
    if (!isPrivateWhatsAppJid(jid) || !msgId) {
      return;
    }

    if (this.processedMessageIds.has(msgId)) {
      return;
    }
    this.processedMessageIds.set(msgId, Date.now());

    // Ignore protocol / reaction / empty system payloads
    const text = extractMessageText(msg).trim();

    // Detect manual office staff replies sent directly from the linked phone / WhatsApp Web
    if (msg.key.fromMe) {
      if (!this.botSentMessageIds.has(msgId) && text.length > 0) {
        const config = getConfig();
        const pauseMinutes = config.manualPauseMinutes || 5;
        const pauseUntil = Date.now() + pauseMinutes * 60 * 1000;
        this.manualPausedChats.set(jid, pauseUntil);

        this.pushLog({
          maskedPhone: maskPhone(extractPhoneFromJid(jid)),
          senderName: 'رد يدوي من موظف المكتب',
          citizenMessage: '—',
          botReply: text.slice(0, 180),
          recordsFound: 0,
          outcome: 'paused_manual_staff',
          note: `تم إيقاف البوت في هذه المحادثة لمدة ${pauseMinutes} دقائق تلقائياً.`,
        });
      }
      return;
    }

    if (!text) {
      return;
    }

    const phone = extractPhoneFromJid(jid);
    const masked = maskPhone(phone);
    const senderName = msg.pushName?.trim() || 'مراجع';

    const config = getConfig();

    // Global bot pause switch from dashboard
    if (!config.botEnabled) {
      this.pushLog({
        maskedPhone: masked,
        senderName,
        citizenMessage: text.slice(0, 220),
        botReply: '',
        recordsFound: 0,
        outcome: 'bot_disabled',
        note: 'البوت متوقف حالياً من لوحة التحكم.',
      });
      return;
    }

    // 5-minute manual staff override check for this specific chat
    const pausedUntil = this.manualPausedChats.get(jid);
    if (pausedUntil && pausedUntil > Date.now()) {
      const remainingMin = Math.ceil((pausedUntil - Date.now()) / 60000);
      this.pushLog({
        maskedPhone: masked,
        senderName,
        citizenMessage: text.slice(0, 220),
        botReply: '',
        recordsFound: 0,
        outcome: 'paused_manual_staff',
        note: `تم تجاهل الرد الآلي لوجود تدخل يدوي من الموظف (متبقي ~${remainingMin} دقيقة).`,
      });
      return;
    }

    try {
      const result = await generateReceptionistReply({
        chatId: jid,
        senderPhone: phone,
        senderPushName: msg.pushName ?? undefined,
        messageText: text,
        useMemory: true,
      });

      if (!this.socket || this.connectionState !== 'connected') {
        return;
      }

      // Brief natural typing indicator so the reply feels human
      try {
        await this.socket.sendPresenceUpdate('composing', jid);
        await new Promise((resolve) => setTimeout(resolve, 900));
      } catch {
        // Presence update is optional
      }

      const sent = await this.socket.sendMessage(jid, { text: result.reply });
      if (sent?.key?.id) {
        this.botSentMessageIds.set(sent.key.id, Date.now());
      }

      try {
        await this.socket.sendPresenceUpdate('paused', jid);
      } catch {
        // Optional
      }

      this.pushLog({
        maskedPhone: masked,
        senderName,
        citizenMessage: text.slice(0, 220),
        botReply: result.reply.slice(0, 280),
        recordsFound: result.recordsFound,
        outcome: 'replied',
      });
    } catch (err) {
      this.pushLog({
        maskedPhone: masked,
        senderName,
        citizenMessage: text.slice(0, 220),
        botReply: '',
        recordsFound: 0,
        outcome: 'error',
        note: err instanceof Error ? err.message : 'تعذر توليد الرد.',
      });
    }
  }
}

export const whatsappBot = new WhatsAppBotManager();
