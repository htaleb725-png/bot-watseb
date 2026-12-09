export type MpPresenceStatus = 'present' | 'absent' | 'baghdad' | 'delegated';

export interface TrainingDirective {
  id: string;
  title: string;
  content: string;
  enabled: boolean;
  updatedAt: string;
}

export interface SupabaseMappingConfig {
  tableName: string;
  nameColumn: string;
  phoneColumn: string;
  ministryColumn: string;
  statusColumn: string;
  receiptColumn: string;
}

export interface OfficeInfoConfig {
  officeName: string;
  address: string;
  workingHours: string;
  mpPresenceStatus: MpPresenceStatus;
  mpPresenceNote: string;
}

export interface AppConfig {
  botEnabled: boolean;
  manualPauseMinutes: number;
  officeInfo: OfficeInfoConfig;
  customInstructions: string;
  directives: TrainingDirective[];
  supabaseMapping: SupabaseMappingConfig;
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
  outcome: 'replied' | 'paused_manual_staff' | 'bot_disabled' | 'error';
  note?: string;
}

export interface BotRuntimeStatus {
  connectionState: WhatsAppConnectionState;
  connectedPhone: string | null;
  connectedName: string | null;
  qrDataUrl: string | null;
  lastError: string | null;
  lastConnectedAt: string | null;
  pausedChats: PausedChatInfo[];
  envStatus: {
    geminiConfigured: boolean;
    supabaseConfigured: boolean;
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

export interface SanitizedCitizenRecord {
  name: string;
  ministry: string;
  status: string;
  receipt: string;
}

export interface DashboardPayload {
  config: AppConfig;
  status: BotRuntimeStatus;
  activity: ActivityLogEntry[];
}

export interface SupabaseTestResponse {
  ok: boolean;
  message: string;
  records: SanitizedCitizenRecord[];
  matchedBy?: string;
}

export interface SimulationResponse {
  reply: string;
  recordsFound: number;
  records: SanitizedCitizenRecord[];
  matchedBy: 'phone' | 'name' | 'none';
}
