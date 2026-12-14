import type {
  ActivityLogEntry,
  AppConfig,
  AuthStateResponse,
  BotRuntimeStatus,
  DashboardPayload,
  DigitalInquiryCard,
  GoogleSheetsConfig,
  SecuritySettingsResponse,
  SheetsIndexStatus,
  SheetsTestResponse,
  SimulationResponse,
} from '../types';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function apiRequest<T>(
  url: string,
  options: {
    method?: string;
    token?: string | null;
    body?: unknown;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.token) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }

  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) {
    throw new ApiError(
      data.error || 'حدث خطأ أثناء الاتصال بالخادم. يرجى المحاولة مجدداً.',
      response.status
    );
  }
  return data;
}

export function fetchAuthState(): Promise<AuthStateResponse> {
  return apiRequest<AuthStateResponse>('/api/auth/state');
}

export function setupFirstRunPassword(
  password: string,
  recoveryEmail?: string
): Promise<{ token: string; expiresAt: number }> {
  return apiRequest<{ token: string; expiresAt: number }>('/api/auth/setup', {
    method: 'POST',
    body: { password, recoveryEmail },
  });
}

export function loginAdmin(password: string): Promise<{ token: string; expiresAt: number }> {
  return apiRequest<{ token: string; expiresAt: number }>('/api/auth/login', {
    method: 'POST',
    body: { password },
  });
}

export function requestPasswordResetEmail(
  email: string
): Promise<{ ok: boolean; message: string }> {
  return apiRequest('/api/auth/forgot', {
    method: 'POST',
    body: { email },
  });
}

export function confirmPasswordReset(
  code: string,
  newPassword: string
): Promise<{ token: string; expiresAt: number }> {
  return apiRequest('/api/auth/reset', {
    method: 'POST',
    body: { code, newPassword },
  });
}

export function fetchSecuritySettings(token: string): Promise<SecuritySettingsResponse> {
  return apiRequest('/api/security', { token });
}

export function saveRecoveryEmail(
  token: string,
  email: string
): Promise<{ recoveryEmail: string; message: string }> {
  return apiRequest('/api/security/email', {
    method: 'PUT',
    token,
    body: { email },
  });
}

export function sendRecoveryTestEmail(
  token: string,
  email?: string
): Promise<{ ok: boolean; message: string }> {
  return apiRequest('/api/security/test-email', {
    method: 'POST',
    token,
    body: { email },
  });
}

export function updateAdminPassword(
  token: string,
  currentPassword: string,
  newPassword: string
): Promise<{ ok: boolean; message: string }> {
  return apiRequest('/api/security/change-password', {
    method: 'POST',
    token,
    body: { currentPassword, newPassword },
  });
}

export function fetchDashboard(token: string): Promise<DashboardPayload> {
  return apiRequest<DashboardPayload>('/api/dashboard', { token });
}

export function fetchWhatsAppStatus(token: string): Promise<{
  botEnabled: boolean;
  status: BotRuntimeStatus;
  activity: ActivityLogEntry[];
}> {
  return apiRequest('/api/whatsapp/status', { token });
}

export function toggleBot(token: string, enabled: boolean): Promise<{ config: AppConfig }> {
  return apiRequest('/api/bot/toggle', {
    method: 'POST',
    token,
    body: { enabled },
  });
}

export function toggleLiveTestMode(
  token: string,
  enabled: boolean
): Promise<{ config: AppConfig; status: BotRuntimeStatus }> {
  return apiRequest('/api/bot/live-test-mode', {
    method: 'POST',
    token,
    body: { enabled },
  });
}

export function toggleVoiceReplies(
  token: string,
  enabled: boolean
): Promise<{ config: AppConfig }> {
  return apiRequest('/api/bot/voice-replies', {
    method: 'POST',
    token,
    body: { enabled },
  });
}

export function connectWhatsApp(token: string): Promise<{ status: BotRuntimeStatus }> {
  return apiRequest('/api/whatsapp/connect', {
    method: 'POST',
    token,
  });
}

export function disconnectWhatsApp(
  token: string,
  regenerateQr = true
): Promise<{ status: BotRuntimeStatus }> {
  return apiRequest('/api/whatsapp/disconnect', {
    method: 'POST',
    token,
    body: { regenerateQr },
  });
}

export function resumePausedChat(
  token: string,
  jid: string
): Promise<{ resumed: boolean; status: BotRuntimeStatus }> {
  return apiRequest('/api/whatsapp/resume-chat', {
    method: 'POST',
    token,
    body: { jid },
  });
}

export function resumeAllPausedChats(
  token: string
): Promise<{ clearedCount: number; status: BotRuntimeStatus }> {
  return apiRequest('/api/whatsapp/resume-all', {
    method: 'POST',
    token,
  });
}

export function saveConfig(
  token: string,
  patch: Partial<AppConfig>
): Promise<{ config: AppConfig }> {
  return apiRequest('/api/config', {
    method: 'PUT',
    token,
    body: patch,
  });
}

export function testGoogleSheets(
  token: string,
  payload: {
    config: GoogleSheetsConfig;
    queryName?: string;
    queryPhone?: string;
    queryCitizenId?: string;
  }
): Promise<SheetsTestResponse> {
  return apiRequest('/api/sheets/test', {
    method: 'POST',
    token,
    body: payload,
  });
}

export function refreshSheetsCache(
  token: string
): Promise<{ ok: boolean; message: string; sheetsIndex: SheetsIndexStatus }> {
  return apiRequest('/api/sheets/refresh', {
    method: 'POST',
    token,
  });
}

export function simulateBotReply(
  token: string,
  payload: {
    message: string;
    phone?: string;
  }
): Promise<SimulationResponse> {
  return apiRequest('/api/bot/simulate', {
    method: 'POST',
    token,
    body: payload,
  });
}

export function fetchDigitalCard(cardId: string): Promise<{ card: DigitalInquiryCard }> {
  return apiRequest<{ card: DigitalInquiryCard }>(`/api/cards/${encodeURIComponent(cardId)}`);
}
