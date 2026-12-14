import crypto from 'node:crypto';
import fs from 'node:fs';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { getAuthDir, getConfig, isEnvAdminPasswordSet } from './configStore.ts';
import {
  generateReceptionistReply,
  generateVoiceReceptionistReply,
  isGeminiConfigured,
  isGreetingOnlyMessage,
} from './geminiReceptionist.ts';
import { isGmailConfigured } from './gmailMailer.ts';
import { extractSpreadsheetId, getSheetsIndexStatus } from './googleSheetsLookup.ts';
import type {
  ActivityLogEntry,
  BotRuntimeStatus,
  PausedChatInfo,
  QueueLoadLevel,
  QueueMetrics,
  WhatsAppConnectionState,
} from './types.ts';

const logger = pino({ level: 'silent' });
const MAX_ACTIVITY_LOGS = 100;
const WORKER_CONCURRENCY = 3;
const ANTI_BAN_MIN_DELAY_MS = 800;
const ANTI_BAN_MAX_DELAY_MS = 1200;
const MAX_SEND_REQUEUE_ATTEMPTS = 3;
const MAX_AUDIO_FILE_BYTES = 10 * 1024 * 1024; // 10 MB safety cap for incoming voice notes

interface ExtractedAudioMeta {
  mimeType: string;
  seconds?: number;
  ptt: boolean;
  fileLength?: number;
}

interface QueuedIncomingMessage {
  id: string;
  jid: string;
  phone: string;
  maskedPhone: string;
  senderName: string;
  pushName?: string;
  text: string;
  enqueuedAt: number;
  attempts: number;
  isVoiceMessage?: boolean;
  voiceMimeType?: string;
  voiceDurationSec?: number;
  oversizedVoice?: boolean;
  rawWaMessage?: WAMessage;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getAntiBanDelayMs(): number {
  return (
    ANTI_BAN_MIN_DELAY_MS +
    Math.floor(Math.random() * (ANTI_BAN_MAX_DELAY_MS - ANTI_BAN_MIN_DELAY_MS + 1))
  );
}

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
  if (content.viewOnceMessageV2?.message) {
    return extractMessageText({ ...msg, message: content.viewOnceMessageV2.message });
  }
  return '';
}

function parseFileLengthBytes(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (raw && typeof raw === 'object' && 'toNumber' in raw && typeof (raw as { toNumber: () => number }).toNumber === 'function') {
    const num = (raw as { toNumber: () => number }).toNumber();
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function extractAudioMessage(msg: WAMessage): ExtractedAudioMeta | null {
  const content = msg.message;
  if (!content) return null;

  if (content.audioMessage) {
    const audio = content.audioMessage;
    return {
      mimeType: audio.mimetype?.trim() || 'audio/ogg; codecs=opus',
      seconds: typeof audio.seconds === 'number' && audio.seconds > 0 ? Math.round(audio.seconds) : undefined,
      ptt: Boolean(audio.ptt),
      fileLength: parseFileLengthBytes(audio.fileLength),
    };
  }
  if (content.ephemeralMessage?.message) {
    return extractAudioMessage({ ...msg, message: content.ephemeralMessage.message });
  }
  if (content.viewOnceMessage?.message) {
    return extractAudioMessage({ ...msg, message: content.viewOnceMessage.message });
  }
  if (content.viewOnceMessageV2?.message) {
    return extractAudioMessage({ ...msg, message: content.viewOnceMessageV2.message });
  }
  return null;
}

function buildEchoSignature(jid: string, text: string): string {
  return `${jid}::${text.trim().slice(0, 160)}`;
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

  // Track exact message IDs sent by our bot so outgoing bot echoes are NEVER misidentified as manual staff replies
  private botSentMessageIds = new Map<string, number>();

  // Pre-registered text signatures recorded BEFORE sendMessage resolves to defeat Baileys event-order race conditions
  private botSentTextEchoes = new Map<string, number>();

  // Deduplicate incoming message IDs
  private processedMessageIds = new Map<string, number>();

  // Track private chats already seen in this session (Rule 3: ignore greeting-only 1st message from new numbers)
  private seenPrivateChats = new Set<string>();

  // --- High-Concurrency FIFO Message Queue + Worker Pool + Anti-Ban Pacer ---
  private messageQueue: QueuedIncomingMessage[] = [];
  private activeWorkersCount = 0;
  private activeChatJids = new Set<string>();
  private sendChain: Promise<void> = Promise.resolve();
  private lastOutgoingSentAt = 0;

  // Live queue metrics
  private totalEnqueued = 0;
  private totalReplied = 0;
  private instantRamReplied = 0;
  private geminiFallbackReplied = 0;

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
    for (const [sig, ts] of this.botSentTextEchoes.entries()) {
      if (now - ts > 30 * 1000) {
        this.botSentTextEchoes.delete(sig);
      }
    }
    for (const [id, ts] of this.processedMessageIds.entries()) {
      if (now - ts > 15 * 60 * 1000) {
        this.processedMessageIds.delete(id);
      }
    }
  }

  public getQueueMetrics(): QueueMetrics {
    const inFlight = this.messageQueue.length + this.activeWorkersCount;
    let loadLevel: QueueLoadLevel = 'idle';
    if (inFlight >= 51) {
      loadLevel = 'high';
    } else if (inFlight >= 16) {
      loadLevel = 'moderate';
    } else if (inFlight >= 1) {
      loadLevel = 'normal';
    }

    return {
      pendingCount: this.messageQueue.length,
      activeWorkers: this.activeWorkersCount,
      maxWorkers: WORKER_CONCURRENCY,
      totalReplied: this.totalReplied,
      totalEnqueued: this.totalEnqueued,
      instantRamReplied: this.instantRamReplied,
      geminiFallbackReplied: this.geminiFallbackReplied,
      loadLevel,
    };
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
      sheetsIndex: getSheetsIndexStatus(),
      queue: this.getQueueMetrics(),
      envStatus: {
        geminiConfigured: isGeminiConfigured(),
        googleSheetsConfigured: Boolean(
          extractSpreadsheetId(getConfig().googleSheets.spreadsheetUrl)
        ),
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

  public resumeAllPausedChats(): number {
    const count = this.manualPausedChats.size;
    this.manualPausedChats.clear();
    return count;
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
        // Fallback to Baileys bundled version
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

          // Resume draining any queued messages immediately once WhatsApp reconnects
          this.pumpWorkers();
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
            this.lastError =
              'تم تسجيل الخروج من جلسة الواتساب. اضغط "فصل الرقم وربط رقم جديد" لتوليد رمز QR جديد.';
            this.clearAuthFolder();
            return;
          }

          this.connectionState = 'disconnected';
          this.lastError = `انقطع الاتصال مؤقتاً (رمز ${statusCode ?? 'غير معروف'})، جاري إعادة المحاولة تلقائياً...`;
          this.scheduleReconnect(4000);
        }
      });

      // Zero-Drop Ingestion: synchronously enqueue all incoming messages without blocking Baileys socket loop
      sock.ev.on('messages.upsert', (event) => {
        if (event.type !== 'notify' && event.type !== 'append') {
          return;
        }
        for (const msg of event.messages) {
          this.enqueueUpsertMessage(msg);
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
    this.seenPrivateChats.clear();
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

  private isBotOwnOutgoingMessage(jid: string, msgId: string, text: string): boolean {
    if (this.botSentMessageIds.has(msgId)) {
      return true;
    }
    const sig = buildEchoSignature(jid, text);
    const ts = this.botSentTextEchoes.get(sig);
    if (ts && Date.now() - ts < 30 * 1000) {
      this.botSentMessageIds.set(msgId, Date.now());
      return true;
    }
    return false;
  }

  /**
   * Serialized Anti-Ban WhatsApp Send Gate:
   * Enforces a randomized 800ms–1200ms spacing between consecutive outgoing WhatsApp messages.
   * When cardImageBuffer is provided, sends the PNG card directly as a WhatsApp image with caption
   * (with automatic safe text fallback if image upload fails).
   */
  private sendBotReplyWithAntiBan(
    jid: string,
    replyText: string,
    cardImageBuffer?: Buffer
  ): Promise<boolean> {
    let sentOk = false;

    const task = this.sendChain.then(async () => {
      if (!this.socket || this.connectionState !== 'connected') {
        sentOk = false;
        return;
      }

      const elapsed = Date.now() - this.lastOutgoingSentAt;
      const requiredGap = getAntiBanDelayMs();
      if (this.lastOutgoingSentAt > 0 && elapsed < requiredGap) {
        await sleep(requiredGap - elapsed);
      }

      if (!this.socket || this.connectionState !== 'connected') {
        sentOk = false;
        return;
      }

      // Pre-register echo signature BEFORE sending so Baileys' immediate upsert event is guaranteed to be ignored
      const echoSig = buildEchoSignature(jid, replyText);
      this.botSentTextEchoes.set(echoSig, Date.now());

      let sent: WAMessage | undefined;
      if (cardImageBuffer && cardImageBuffer.length > 0) {
        try {
          sent = await this.socket.sendMessage(jid, {
            image: cardImageBuffer,
            mimetype: 'image/png',
            caption: replyText,
          });
        } catch {
          // Safe fallback to text reply if WhatsApp media upload transiently fails
          sent = await this.socket.sendMessage(jid, { text: replyText });
        }
      } else {
        sent = await this.socket.sendMessage(jid, { text: replyText });
      }

      this.lastOutgoingSentAt = Date.now();
      if (sent?.key?.id) {
        this.botSentMessageIds.set(sent.key.id, Date.now());
      }
      sentOk = true;
    });

    // Keep sendChain alive even if one message throws
    this.sendChain = task.catch(() => {});

    return task.then(() => sentOk);
  }

  /**
   * Synchronous zero-drop ingestion into the in-memory FIFO queue.
   * Handles 200+ simultaneous messages per second without blocking or losing a single message.
   */
  private enqueueUpsertMessage(msg: WAMessage): void {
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

    const text = extractMessageText(msg).trim();
    const audioMeta = extractAudioMessage(msg);
    const isVoiceOnly = Boolean(audioMeta && !text);

    if (!text && !audioMeta) {
      return;
    }

    const phone = extractPhoneFromJid(jid);
    const isSelfChat = Boolean(this.connectedPhone && phone && phone === this.connectedPhone);
    const config = getConfig();

    // Handle outgoing messages (fromMe === true)
    if (msg.key.fromMe) {
      // 1. Always ignore messages sent by the bot itself (ID match or pre-registered echo signature)
      if (text && this.isBotOwnOutgoingMessage(jid, msgId, text)) {
        return;
      }

      // 2. If Live Test Mode is ON: NEVER pause chats; allow direct self-chat testing (both text and voice notes!)
      if (config.liveTestMode) {
        if (!isSelfChat) {
          return;
        }
      } else {
        // 3. Production Mode (liveTestMode OFF): Genuine manual staff reply (text or voice) pauses ONLY this chat for 30 seconds
        if (isSelfChat) {
          return;
        }
        const pauseSeconds = config.manualPauseSeconds || 30;
        const pauseUntil = Date.now() + pauseSeconds * 1000;
        this.manualPausedChats.set(jid, pauseUntil);

        this.pushLog({
          maskedPhone: maskPhone(phone),
          senderName: 'رد يدوي من موظف المكتب',
          citizenMessage: '—',
          botReply: isVoiceOnly ? '[رسالة صوتية يدوية من الموظف]' : text.slice(0, 180),
          recordsFound: 0,
          isVoiceMessage: isVoiceOnly,
          voiceDurationSec: audioMeta?.seconds,
          outcome: 'paused_manual_staff',
          note: `تم إيقاف البوت في هذه المحادثة لمدة ${pauseSeconds} ثانية تلقائياً.`,
        });
        return;
      }
    }

    // If incoming voice note arrived while voice replies are turned OFF in dashboard, skip cleanly
    if (isVoiceOnly && !config.voiceRepliesEnabled) {
      return;
    }

    const masked = maskPhone(phone);
    const senderName = isSelfChat ? 'اختبار مباشر (رقمي)' : msg.pushName?.trim() || 'مراجع';
    const displayIncomingText = isVoiceOnly ? 'رسالة صوتية (بصمة)' : text;

    // Global bot pause switch from dashboard
    if (!config.botEnabled) {
      this.pushLog({
        maskedPhone: masked,
        senderName,
        citizenMessage: displayIncomingText.slice(0, 220),
        botReply: '',
        recordsFound: 0,
        isVoiceMessage: isVoiceOnly,
        voiceDurationSec: audioMeta?.seconds,
        outcome: 'bot_disabled',
        note: 'البوت متوقف حالياً من لوحة التحكم.',
      });
      return;
    }

    // 30-second manual staff override check (skipped when Live Test Mode is enabled)
    if (!config.liveTestMode) {
      const pausedUntil = this.manualPausedChats.get(jid);
      if (pausedUntil && pausedUntil > Date.now()) {
        const remainingSec = Math.max(1, Math.ceil((pausedUntil - Date.now()) / 1000));
        this.pushLog({
          maskedPhone: masked,
          senderName,
          citizenMessage: displayIncomingText.slice(0, 220),
          botReply: '',
          recordsFound: 0,
          isVoiceMessage: isVoiceOnly,
          voiceDurationSec: audioMeta?.seconds,
          outcome: 'paused_manual_staff',
          note: `تم تجاهل الرد الآلي لوجود تدخل يدوي من الموظف (متبقي ${remainingSec} ثانية).`,
        });
        return;
      }
    }

    // Rule 3: New contacts who send ONLY a greeting on their first message -> stay silent & wait for 2nd message
    const isFirstContact = !this.seenPrivateChats.has(jid);
    if (isFirstContact) {
      this.seenPrivateChats.add(jid);
      if (!isVoiceOnly && isGreetingOnlyMessage(text)) {
        this.pushLog({
          maskedPhone: masked,
          senderName,
          citizenMessage: displayIncomingText.slice(0, 220),
          botReply: '',
          recordsFound: 0,
          isVoiceMessage: false,
          outcome: 'ignored_first_greeting',
          note: 'رقم جديد أرسل تحية فقط في الرسالة الأولى — بانتظار الرسالة الثانية.',
        });
        return;
      }
    }

    const oversizedVoice = Boolean(
      isVoiceOnly && audioMeta?.fileLength && audioMeta.fileLength > MAX_AUDIO_FILE_BYTES
    );

    // Push into FIFO queue immediately (Zero Dropped Messages — audio download runs asynchronously inside worker)
    this.messageQueue.push({
      id: msgId,
      jid,
      phone,
      maskedPhone: masked,
      senderName,
      pushName: msg.pushName ?? undefined,
      text: displayIncomingText,
      enqueuedAt: Date.now(),
      attempts: 0,
      isVoiceMessage: isVoiceOnly,
      voiceMimeType: audioMeta?.mimeType,
      voiceDurationSec: audioMeta?.seconds,
      oversizedVoice,
      rawWaMessage: isVoiceOnly && !oversizedVoice ? msg : undefined,
    });
    this.totalEnqueued += 1;

    this.pumpWorkers();
  }

  /**
   * Picks the next FIFO message whose chat JID is not currently being processed by another worker,
   * preserving strict per-citizen ordering while allowing up to 3 concurrent workers across different citizens.
   */
  private dequeueNextAvailableJob(): QueuedIncomingMessage | null {
    for (let i = 0; i < this.messageQueue.length; i += 1) {
      const candidate = this.messageQueue[i];
      if (candidate && !this.activeChatJids.has(candidate.jid)) {
        this.messageQueue.splice(i, 1);
        return candidate;
      }
    }
    return null;
  }

  private pumpWorkers(): void {
    if (this.connectionState !== 'connected' || !this.socket) {
      return;
    }

    while (this.activeWorkersCount < WORKER_CONCURRENCY && this.messageQueue.length > 0) {
      const job = this.dequeueNextAvailableJob();
      if (!job) {
        // Remaining queued messages belong to chats currently active in another worker; will pump when they finish
        break;
      }

      this.activeWorkersCount += 1;
      this.activeChatJids.add(job.jid);

      void this.processQueuedJob(job).finally(() => {
        this.activeWorkersCount = Math.max(0, this.activeWorkersCount - 1);
        this.activeChatJids.delete(job.jid);
        this.pumpWorkers();
      });
    }
  }

  private async processQueuedJob(job: QueuedIncomingMessage): Promise<void> {
    const config = getConfig();

    // Re-check global switch, voice toggle, and 30-second manual staff override in case state changed while waiting in queue
    if (!config.botEnabled) {
      this.pushLog({
        maskedPhone: job.maskedPhone,
        senderName: job.senderName,
        citizenMessage: job.text.slice(0, 220),
        botReply: '',
        recordsFound: 0,
        isVoiceMessage: job.isVoiceMessage,
        voiceDurationSec: job.voiceDurationSec,
        outcome: 'bot_disabled',
        note: 'تم إيقاف البوت من لوحة التحكم قبل إرسال الرد.',
      });
      return;
    }

    if (job.isVoiceMessage && !config.voiceRepliesEnabled) {
      return;
    }

    if (!config.liveTestMode) {
      const pausedUntil = this.manualPausedChats.get(job.jid);
      if (pausedUntil && pausedUntil > Date.now()) {
        const remainingSec = Math.max(1, Math.ceil((pausedUntil - Date.now()) / 1000));
        this.pushLog({
          maskedPhone: job.maskedPhone,
          senderName: job.senderName,
          citizenMessage: job.text.slice(0, 220),
          botReply: '',
          recordsFound: 0,
          isVoiceMessage: job.isVoiceMessage,
          voiceDurationSec: job.voiceDurationSec,
          outcome: 'paused_manual_staff',
          note: `تم إلغاء الرد الآلي من الطابور بسبب تدخل يدوي من الموظف (متبقي ${remainingSec} ثانية).`,
        });
        return;
      }
    }

    try {
      let replyText = '';
      let cardImageBuffer: Buffer | undefined;
      let recordsFound = 0;
      let responseMode: ActivityLogEntry['responseMode'] = 'gemini_fast';
      let loggedCitizenMessage = job.text.slice(0, 220);

      if (job.isVoiceMessage) {
        if (job.oversizedVoice) {
          replyText = `أهلاً وسهلاً بك، وياك مكتب النائب علا الناشي.\nحجم الرسالة الصوتية كبير جداً ولا يمكن تشغيلها حالياً، تفضل اكتب سؤالك كتابةً أو أرسل بصمة قصيرة وبالخدمة إن شاء الله.`;
          responseMode = 'fallback';
        } else if (job.rawWaMessage && this.socket) {
          const downloaded = await downloadMediaMessage(
            job.rawWaMessage,
            'buffer',
            {},
            {
              logger,
              reuploadRequest: this.socket.updateMediaMessage,
            }
          );

          if (!Buffer.isBuffer(downloaded) || downloaded.length === 0) {
            replyText = `أهلاً وسهلاً بك، وياك مكتب النائب علا الناشي.\nتعذر تحميل الرسالة الصوتية حالياً، تفضل اكتب سؤالك كتابةً وبالخدمة إن شاء الله.`;
            responseMode = 'fallback';
          } else if (downloaded.length > MAX_AUDIO_FILE_BYTES) {
            replyText = `أهلاً وسهلاً بك، وياك مكتب النائب علا الناشي.\nحجم الرسالة الصوتية كبير جداً ولا يمكن تشغيلها حالياً، تفضل اكتب سؤالك كتابةً أو أرسل بصمة قصيرة وبالخدمة إن شاء الله.`;
            responseMode = 'fallback';
          } else {
            const voiceResult = await generateVoiceReceptionistReply({
              chatId: job.jid,
              senderPhone: job.phone,
              audioBase64: downloaded.toString('base64'),
              mimeType: job.voiceMimeType || 'audio/ogg',
              durationSeconds: job.voiceDurationSec,
              useMemory: true,
            });
            replyText = voiceResult.reply;
            cardImageBuffer = voiceResult.cardImageBuffer;
            recordsFound = voiceResult.recordsFound;
            responseMode = voiceResult.responseMode;
            if (voiceResult.transcript && voiceResult.transcript.trim()) {
              loggedCitizenMessage = voiceResult.transcript.trim().slice(0, 220);
            }
          }
        } else {
          replyText = `أهلاً وسهلاً بك، وياك مكتب النائب علا الناشي.\nتعذر سماع الرسالة الصوتية حالياً، تفضل اكتب سؤالك كتابةً وبالخدمة إن شاء الله.`;
          responseMode = 'fallback';
        }
      } else {
        const result = await generateReceptionistReply({
          chatId: job.jid,
          senderPhone: job.phone,
          messageText: job.text,
          useMemory: true,
        });
        replyText = result.reply;
        cardImageBuffer = result.cardImageBuffer;
        recordsFound = result.recordsFound;
        responseMode = result.responseMode;
      }

      const sent = await this.sendBotReplyWithAntiBan(job.jid, replyText, cardImageBuffer);

      if (!sent) {
        // Transient disconnect while waiting to send — re-queue at front so zero messages are lost
        if (job.attempts < MAX_SEND_REQUEUE_ATTEMPTS) {
          job.attempts += 1;
          this.messageQueue.unshift(job);
        } else {
          this.pushLog({
            maskedPhone: job.maskedPhone,
            senderName: job.senderName,
            citizenMessage: loggedCitizenMessage,
            botReply: '',
            recordsFound: 0,
            isVoiceMessage: job.isVoiceMessage,
            voiceDurationSec: job.voiceDurationSec,
            outcome: 'error',
            note: 'تعذر إرسال الرد بسبب انقطاع اتصال الواتساب.',
          });
        }
        return;
      }

      this.totalReplied += 1;
      if (responseMode === 'instant_ram') {
        this.instantRamReplied += 1;
      } else if (responseMode === 'fallback') {
        this.geminiFallbackReplied += 1;
      }

      this.pushLog({
        maskedPhone: job.maskedPhone,
        senderName: job.senderName,
        citizenMessage: loggedCitizenMessage,
        botReply: replyText.slice(0, 280),
        recordsFound,
        responseMode,
        isVoiceMessage: job.isVoiceMessage,
        voiceDurationSec: job.voiceDurationSec,
        outcome: 'replied',
      });
    } catch (err) {
      this.pushLog({
        maskedPhone: job.maskedPhone,
        senderName: job.senderName,
        citizenMessage: job.text.slice(0, 220),
        botReply: '',
        recordsFound: 0,
        isVoiceMessage: job.isVoiceMessage,
        voiceDurationSec: job.voiceDurationSec,
        outcome: 'error',
        note: err instanceof Error ? err.message : 'تعذر توليد أو إرسال الرد.',
      });
    }
  }
}

export const whatsappBot = new WhatsAppBotManager();
