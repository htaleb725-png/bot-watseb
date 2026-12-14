import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  FileSpreadsheet,
  LayoutTemplate,
  LogOut,
  Mail,
  Menu,
  MessageSquareText,
  Power,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import { ActivitySection } from './components/ActivitySection';
import { CardSettingsSection } from './components/CardSettingsSection';
import { DigitalCardPage } from './components/DigitalCardPage';
import { GoogleSheetsSection } from './components/GoogleSheetsSection';
import { LoginGate } from './components/LoginGate';
import { SecuritySection } from './components/SecuritySection';
import { TrainingSection } from './components/TrainingSection';
import { WhatsAppSection } from './components/WhatsAppSection';
import {
  ApiError,
  connectWhatsApp,
  disconnectWhatsApp,
  fetchAuthState,
  fetchDashboard,
  fetchWhatsAppStatus,
  refreshSheetsCache,
  resumeAllPausedChats,
  resumePausedChat,
  saveConfig,
  simulateBotReply,
  testGoogleSheets,
  toggleBot,
  toggleLiveTestMode,
  toggleVoiceReplies,
} from './lib/api';
import type {
  ActivityLogEntry,
  AppConfig,
  AuthStateResponse,
  BotRuntimeStatus,
  GoogleSheetsConfig,
} from './types';

type NavTab = 'whatsapp' | 'training' | 'card' | 'sheets' | 'activity' | 'security';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Smartphone }> = [
  { id: 'whatsapp', label: 'الربط والتشغيل', icon: Smartphone },
  { id: 'training', label: 'التدريب والأوامر', icon: MessageSquareText },
  { id: 'card', label: 'إعدادات شكل البطاقة', icon: LayoutTemplate },
  { id: 'sheets', label: 'ملف Google Sheets', icon: FileSpreadsheet },
  { id: 'activity', label: 'سجل الاستعلامات', icon: Activity },
  { id: 'security', label: 'الأمان وبريد Gmail', icon: Mail },
];

const DIGITAL_CARD_ROUTE_REGEX = /^\/card\/([A-Za-z0-9_-]{12,32})\/?$/;

export default function App() {
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
  const cardMatch = pathname.match(DIGITAL_CARD_ROUTE_REGEX);

  if (cardMatch && cardMatch[1]) {
    return <DigitalCardPage cardId={cardMatch[1]} />;
  }

  return <AdminDashboardApp />;
}

function AdminDashboardApp() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authState, setAuthState] = useState<AuthStateResponse>({
    needsSetup: false,
    gmailConfigured: false,
    hasRecoveryEmail: false,
    maskedRecoveryEmail: null,
    envPasswordActive: false,
  });
  // Bearer token kept strictly in React memory (never persisted to localStorage/sessionStorage)
  const [token, setToken] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<NavTab>('whatsapp');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [config, setConfig] = useState<AppConfig | null>(null);
  const [status, setStatus] = useState<BotRuntimeStatus | null>(null);
  const [activity, setActivity] = useState<ActivityLogEntry[]>([]);
  const [loadingDashboard, setLoadingDashboard] = useState(false);
  const [quickToggling, setQuickToggling] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const showNotice = useCallback((type: 'success' | 'error', text: string) => {
    setNotice({ type, text });
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  const refreshAuthState = useCallback(() => {
    fetchAuthState()
      .then((res) => {
        setAuthState(res);
        setAuthChecked(true);
      })
      .catch(() => {
        setAuthChecked(true);
      });
  }, []);

  useEffect(() => {
    refreshAuthState();
  }, [refreshAuthState]);

  const handleAuthError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        setToken(null);
        setConfig(null);
        setStatus(null);
        showNotice('error', 'انتهت جلسة الدخول. يرجى تسجيل الدخول مجدداً.');
        return true;
      }
      return false;
    },
    [showNotice]
  );

  // Initial load after login
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoadingDashboard(true);
    fetchDashboard(token)
      .then((data) => {
        if (!cancelled) {
          setConfig(data.config);
          setStatus(data.status);
          setActivity(data.activity);
        }
      })
      .catch((err) => {
        if (!cancelled && !handleAuthError(err)) {
          showNotice('error', err instanceof Error ? err.message : 'تعذر تحميل بيانات لوحة التحكم.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingDashboard(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, handleAuthError, showNotice]);

  // Live 3-second polling for WhatsApp QR Code, connection state, paused countdowns, and activity
  useEffect(() => {
    if (!token) return;
    const interval = setInterval(() => {
      fetchWhatsAppStatus(token)
        .then((res) => {
          setStatus(res.status);
          setActivity(res.activity);
          setConfig((prev) => (prev ? { ...prev, botEnabled: res.botEnabled } : prev));
        })
        .catch((err) => {
          handleAuthError(err);
        });
    }, 3000);

    return () => clearInterval(interval);
  }, [token, handleAuthError]);

  async function handleToggleBot(enabled: boolean) {
    if (!token) return;
    setQuickToggling(true);
    try {
      const res = await toggleBot(token, enabled);
      setConfig(res.config);
      showNotice('success', enabled ? 'تم تشغيل البوت فوراً.' : 'تم إيقاف البوت فوراً.');
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر تغيير حالة البوت.');
      }
    } finally {
      setQuickToggling(false);
    }
  }

  async function handleConnectWhatsApp() {
    if (!token) return;
    try {
      const res = await connectWhatsApp(token);
      setStatus(res.status);
      showNotice('success', 'تم بدء الاتصال لتوليد رمز QR.');
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر بدء ربط الواتساب.');
      }
    }
  }

  async function handleDisconnectWhatsApp() {
    if (!token) return;
    try {
      const res = await disconnectWhatsApp(token, true);
      setStatus(res.status);
      showNotice('success', 'تم فصل الرقم الحالي وجاري عرض رمز QR لربط رقم جديد.');
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر فصل رقم الواتساب.');
      }
    }
  }

  async function handleToggleLiveTestMode(enabled: boolean) {
    if (!token) return;
    try {
      const res = await toggleLiveTestMode(token, enabled);
      setConfig(res.config);
      setStatus(res.status);
      showNotice(
        'success',
        enabled
          ? 'تم تفعيل وضع الاختبار المباشر وإلغاء الإيقاف المؤقت — لن يتوقف البوت عند رسائلك.'
          : 'تم التحويل لوضع الدوام الفعلي (إيقاف 30 ثانية عند رد موظف المكتب يدوياً).'
      );
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر تغيير وضع الاختبار.');
      }
    }
  }

  async function handleToggleVoiceReplies(enabled: boolean) {
    if (!token) return;
    try {
      const res = await toggleVoiceReplies(token, enabled);
      setConfig(res.config);
      showNotice(
        'success',
        enabled
          ? 'تم تفعيل الاستماع والرد على الرسائل الصوتية (البصمات) فوراً.'
          : 'تم إيقاف الرد على الرسائل الصوتية (البصمات) مؤقتاً.'
      );
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر تحديث إعداد البصمات الصوتية.');
      }
    }
  }

  async function handleResumePausedChat(jid: string) {
    if (!token) return;
    try {
      const res = await resumePausedChat(token, jid);
      setStatus(res.status);
      showNotice('success', 'تم استئناف الرد الآلي لهذه المحادثة.');
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر استئناف المحادثة.');
      }
    }
  }

  async function handleResumeAllChats() {
    if (!token) return;
    try {
      const res = await resumeAllPausedChats(token);
      setStatus(res.status);
      showNotice(
        'success',
        res.clearedCount > 0
          ? `تم إلغاء الإيقاف المؤقت لـ ${res.clearedCount} محادثة فوراً.`
          : 'لا توجد محادثات موقوفة حالياً — جميع المحادثات نشطة.'
      );
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر إلغاء الإيقاف المؤقت.');
      }
    }
  }

  async function handleSaveConfig(patch: Partial<AppConfig>) {
    if (!token) return;
    try {
      const res = await saveConfig(token, patch);
      setConfig(res.config);
      showNotice('success', 'تم حفظ التعديلات وتطبيقها على البوت فوراً.');
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر حفظ الإعدادات.');
      }
    }
  }

  async function handleSaveSheets(sheetsConfig: GoogleSheetsConfig) {
    await handleSaveConfig({ googleSheets: sheetsConfig });
  }

  async function handleRefreshSheetsCache() {
    if (!token) return;
    try {
      const res = await refreshSheetsCache(token);
      setStatus((prev) => (prev ? { ...prev, sheetsIndex: res.sheetsIndex } : prev));
      showNotice('success', res.message);
    } catch (err) {
      if (!handleAuthError(err)) {
        showNotice('error', err instanceof Error ? err.message : 'تعذر تحديث البيانات.');
      }
    }
  }

  function handleLogout() {
    setToken(null);
    setConfig(null);
    setStatus(null);
    setActivity([]);
    refreshAuthState();
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <p className="text-sm text-slate-600">جاري تجهيز لوحة التحكم...</p>
      </div>
    );
  }

  if (!token) {
    return (
      <LoginGate
        authState={authState}
        onAuthenticated={(newToken) => {
          setAuthState((prev) => ({ ...prev, needsSetup: false }));
          setToken(newToken);
        }}
      />
    );
  }

  const activeNavMeta = NAV_ITEMS.find((n) => n.id === activeTab)!;

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Desktop Sidebar (260px RTL Right Rail) */}
      <aside className="hidden lg:flex lg:flex-col lg:w-[260px] shrink-0 bg-slate-950 text-slate-100 border-l border-slate-800">
        <div className="px-6 py-6 border-b border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-800 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-bold text-white truncate">مكتب النائب علا الناشي</p>
              <p className="text-xs text-slate-400 truncate mt-0.5">إدارة استعلامات الناصرية</p>
            </div>
          </div>
        </div>

        <nav className="flex-1 px-3 py-5 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full h-10 px-3 rounded-lg flex items-center gap-3 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-emerald-900/90 text-white'
                    : 'text-slate-300 hover:bg-slate-900 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="px-6 py-5 border-t border-slate-800 space-y-4">
          <div className="text-xs text-slate-400 space-y-1 leading-relaxed">
            <p className="text-slate-200 font-medium">الناصرية — حي الشموخ</p>
            <p>مقابل مجمع تينا السكني</p>
            <p className="tabular-nums">الدوام: 8:00 صباحاً – 12:00 ظهراً</p>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="w-full h-9 px-3 rounded-lg border border-slate-800 hover:bg-slate-900 text-slate-300 hover:text-white text-xs font-medium inline-flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>تسجيل الخروج</span>
          </button>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative w-72 max-w-[85vw] bg-slate-950 text-slate-100 flex flex-col h-full z-10">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <span className="text-sm font-bold text-white">مكتب النائب علا الناشي</span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                aria-label="إغلاق القائمة"
                className="w-9 h-9 rounded-lg text-slate-400 hover:text-white flex items-center justify-center"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 px-3 py-4 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`w-full h-11 px-3 rounded-lg flex items-center gap-3 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-emerald-900 text-white'
                        : 'text-slate-300 hover:bg-slate-900 hover:text-white'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-800">
              <button
                type="button"
                onClick={handleLogout}
                className="w-full h-10 px-3 rounded-lg border border-slate-800 text-slate-300 hover:text-white text-sm font-medium inline-flex items-center justify-center gap-2"
              >
                <LogOut className="w-4 h-4" />
                <span>تسجيل الخروج</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Header — Contextual Breadcrumb + Single Primary Bot Power Action */}
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-8 flex items-center justify-between gap-4 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="فتح القائمة"
              className="lg:hidden w-10 h-10 rounded-lg border border-slate-200 text-slate-700 flex items-center justify-center shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-500 hidden sm:inline whitespace-nowrap">لوحة الإدارة</span>
              <span className="text-slate-300 hidden sm:inline" aria-hidden="true">/</span>
              <h1 className="font-bold text-slate-900 truncate">{activeNavMeta.label}</h1>
            </div>
          </div>

          {config && (
            <button
              type="button"
              onClick={() => handleToggleBot(!config.botEnabled)}
              disabled={quickToggling}
              className={`h-9 px-4 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60 ${
                config.botEnabled
                  ? 'bg-emerald-900 hover:bg-emerald-800 text-white'
                  : 'bg-slate-900 hover:bg-slate-800 text-white'
              }`}
            >
              <Power className="w-4 h-4" />
              <span>{config.botEnabled ? 'البوت يعمل · إيقاف' : 'البوت متوقف · تشغيل'}</span>
            </button>
          )}
        </header>

        {/* Main Workspace Canvas */}
        <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-8 py-8">
          {notice && (
            <div
              role="status"
              className={`mb-6 rounded-lg border px-4 py-3 text-sm flex items-center justify-between gap-4 ${
                notice.type === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-red-200 bg-red-50 text-red-800'
              }`}
            >
              <span>{notice.text}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="إغلاق التنبيه"
                className="text-current opacity-70 hover:opacity-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {loadingDashboard || !config || !status ? (
            <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                {[0, 1, 2].map((idx) => (
                  <div
                    key={idx}
                    className="h-28 bg-white border border-slate-200 rounded-xl animate-pulse"
                  />
                ))}
              </div>
              <div className="h-80 bg-white border border-slate-200 rounded-xl animate-pulse" />
            </div>
          ) : (
            <>
              {activeTab === 'whatsapp' && (
                <WhatsAppSection
                  config={config}
                  status={status}
                  onToggleBot={handleToggleBot}
                  onToggleLiveTestMode={handleToggleLiveTestMode}
                  onToggleVoiceReplies={handleToggleVoiceReplies}
                  onConnect={handleConnectWhatsApp}
                  onDisconnect={handleDisconnectWhatsApp}
                  onResumeChat={handleResumePausedChat}
                  onResumeAllChats={handleResumeAllChats}
                />
              )}

              {activeTab === 'training' && (
                <TrainingSection
                  config={config}
                  onSaveConfig={handleSaveConfig}
                  onSimulate={(payload) => simulateBotReply(token, payload)}
                />
              )}

              {activeTab === 'card' && (
                <CardSettingsSection
                  config={config}
                  onSaveCardSettings={(cardSettings) => handleSaveConfig({ cardSettings })}
                />
              )}

              {activeTab === 'sheets' && (
                <GoogleSheetsSection
                  config={config}
                  sheetsIndex={status.sheetsIndex}
                  onSaveSheets={handleSaveSheets}
                  onTestSheets={(payload) => testGoogleSheets(token, payload)}
                  onRefreshCache={handleRefreshSheetsCache}
                />
              )}

              {activeTab === 'activity' && (
                <ActivitySection activity={activity} envStatus={status.envStatus} />
              )}

              {activeTab === 'security' && (
                <SecuritySection token={token} onNotify={showNotice} />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
