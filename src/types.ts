export type MpPresenceStatus = 'present' | 'absent' | 'baghdad' | 'delegated';

export interface TrainingDirective {
  id: string;
  title: string;
  content: string;
  enabled: boolean;
  updatedAt: string;
}

export interface ExtraSheetDisplayColumn {
  header: string;
  label: string;
}

export interface ExtraSheetConfig {
  id: string;
  sheetName: string;
  sectionLabel: string;
  enabled: boolean;
  nameColumn: string;
  citizenIdColumn: string;
  phoneColumn: string;
  displayColumns: ExtraSheetDisplayColumn[];
}

export interface GoogleSheetsConfig {
  spreadsheetUrl: string;
  transactionsSheet: string;
  interviewsSheet: string;
  inquiriesSheet: string;
  organizationSheet: string;
  extraSheets: ExtraSheetConfig[];
}

export interface OfficeInfoConfig {
  officeName: string;
  address: string;
  workingHours: string;
  mpPresenceStatus: MpPresenceStatus;
  mpPresenceNote: string;
}

export type DigitalCardTheme = 'classic' | 'modern' | 'compact';

export type DigitalCardFieldKey =
  | 'citizenName'
  | 'requestType'
  | 'ministry'
  | 'referenceNumber'
  | 'status'
  | 'receiptStatus'
  | 'publicNote';

export interface DigitalCardFieldConfig {
  key: DigitalCardFieldKey;
  label: string;
  visible: boolean;
}

export interface DigitalCardSettings {
  theme: DigitalCardTheme;
  primaryColor: string;
  secondaryColor: string;
  headerTitle: string;
  headerSubtitle: string;
  closingMessage: string;
  publicNoteText: string;
  showOfficeFooter: boolean;
  fields: DigitalCardFieldConfig[];
  whatsappTemplate: string;
}

export interface AppConfig {
  botEnabled: boolean;
  liveTestMode: boolean;
  voiceRepliesEnabled: boolean;
  manualPauseSeconds: number;
  officeInfo: OfficeInfoConfig;
  customInstructions: string;
  directives: TrainingDirective[];
  googleSheets: GoogleSheetsConfig;
  cardSettings: DigitalCardSettings;
  updatedAt: string;
}

export type WhatsAppConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'qr_ready'
  | 'connected'
  | 'logged_out';

export interface PausedChatInfo {
  jid: string;
  maskedPhone: string;
  pausedUntil: number;
  remainingSeconds: number;
}

export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  maskedPhone: string;
  senderName: string;
  citizenMessage: string;
  botReply: string;
  recordsFound: number;
  responseMode?: 'instant_ram' | 'gemini_fast' | 'fallback';
  isVoiceMessage?: boolean;
  voiceDurationSec?: number;
  outcome: 'replied' | 'paused_manual_staff' | 'bot_disabled' | 'ignored_first_greeting' | 'error';
  note?: string;
}

export interface SheetsIndexStatus {
  lastSyncedAt: string | null;
  isSyncing: boolean;
  totalRowsIndexed: number;
  sheetRowCounts: Record<string, number>;
  lastSyncError: string | null;
}

export type QueueLoadLevel = 'idle' | 'normal' | 'moderate' | 'high';

export interface QueueMetrics {
  pendingCount: number;
  activeWorkers: number;
  maxWorkers: number;
  totalReplied: number;
  totalEnqueued: number;
  instantRamReplied: number;
  geminiFallbackReplied: number;
  loadLevel: QueueLoadLevel;
}

export interface BotRuntimeStatus {
  connectionState: WhatsAppConnectionState;
  connectedPhone: string | null;
  connectedName: string | null;
  qrDataUrl: string | null;
  lastError: string | null;
  lastConnectedAt: string | null;
  pausedChats: PausedChatInfo[];
  sheetsIndex: SheetsIndexStatus;
  queue: QueueMetrics;
  envStatus: {
    geminiConfigured: boolean;
    googleSheetsConfigured: boolean;
    adminPasswordConfigured: boolean;
    gmailConfigured: boolean;
  };
}

export interface AuthStateResponse {
  needsSetup: boolean;
  gmailConfigured: boolean;
  hasRecoveryEmail: boolean;
  maskedRecoveryEmail: string | null;
  envPasswordActive: boolean;
}

export interface SecuritySettingsResponse {
  recoveryEmail: string;
  gmailConfigured: boolean;
  configuredSenderEmail: string | null;
  envPasswordActive: boolean;
}

export interface SanitizedTransactionRecord {
  applicantName: string;
  ministry: string;
  requestType: string;
  outgoingNumber: string;
  outgoingDate: string;
  completionStatus: string;
  receiptStatus: string;
}

export interface SanitizedInterviewRecord {
  citizenName: string;
  subject: string;
  interviewDate: string;
  interviewTime: string;
  status: string;
}

export interface SanitizedExtraRecord {
  sectionLabel: string;
  sheetName: string;
  fields: Array<{ label: string; value: string }>;
}

export interface CitizenLookupBundle {
  configured: boolean;
  citizenName: string | null;
  citizenIds: string[];
  matchedBy: 'citizen_id' | 'phone' | 'name' | 'none';
  transactions: SanitizedTransactionRecord[];
  interviews: SanitizedInterviewRecord[];
  extraRecords: SanitizedExtraRecord[];
  registeredInInquiriesOnly: boolean;
  ambiguousMatch?: boolean;
  ambiguousPersonCount?: number;
  ambiguousQueryName?: string;
  totalRequests: number;
  sheetsChecked: string[];
  warnings: string[];
  error?: string;
}

export interface DashboardPayload {
  config: AppConfig;
  status: BotRuntimeStatus;
  activity: ActivityLogEntry[];
}

export interface SheetsTestResponse {
  ok: boolean;
  message: string;
  bundle: CitizenLookupBundle;
  formattedPreview: string;
}

export interface DigitalCardItem {
  kind: 'transaction' | 'interview' | 'extra';
  categoryLabel: string;
  title: string;
  ministryOrPlace?: string;
  referenceNumber?: string;
  referenceDate?: string;
  status: string;
  secondaryStatus?: string;
  publicDetails: Array<{ label: string; value: string }>;
}

export interface DigitalInquiryCard {
  id: string;
  issuedAt: string;
  expiresAt: string;
  officeName: string;
  officeAddress: string;
  officeHours: string;
  citizenName: string;
  citizenReferenceId?: string;
  totalRequests: number;
  items: DigitalCardItem[];
  closingMessage: string;
  theme?: DigitalCardTheme;
  primaryColor?: string;
  secondaryColor?: string;
  headerTitle?: string;
  headerSubtitle?: string;
  showCitizenName?: boolean;
  citizenNameLabel?: string;
  showOfficeFooter?: boolean;
}

export interface SimulationResponse {
  reply: string;
  recordsFound: number;
  lookup: CitizenLookupBundle;
  formattedReport: string;
  responseMode?: 'instant_ram' | 'gemini_fast' | 'fallback';
  cardId?: string;
  cardUrl?: string;
  cardImageDataUrl?: string;
}
