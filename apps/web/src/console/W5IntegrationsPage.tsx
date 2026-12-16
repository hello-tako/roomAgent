import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  MessageSquare,
  Plug,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Webhook,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { errorText, listEmployees } from "../api/kumiro";
import {
  CHAT_CHANNELS,
  CHAT_WAKE_POLICIES,
  TOOL_MODES,
  TOOL_PROVIDERS,
  createChatConnector,
  createPublicWebhook,
  createToolConnector,
  deleteChatConnector,
  deletePublicWebhook,
  deleteToolConnector,
  getRoomSnapshot,
  isW5FeatureDisabledError,
  listChatConnectors,
  listPublicWebhooks,
  listToolConnectors,
  publicOpenApiUrl,
  syncToolConnector,
  testPublicWebhook,
  type ChatChannel,
  type ChatConnectorRecord,
  type ChatWakePolicy,
  type PublicWebhookRecord,
  type PublicWebhookTestResult,
  type ToolConnectorMode,
  type ToolConnectorRecord,
  type ToolProvider,
  type ToolSyncDeliveryRecord,
} from "../api/w5";
import { useI18n } from "../shared/i18n";
import {
  ProtocolLocalBridgeIcon,
  ProtocolMcpIcon,
  ProtocolWebhookIcon,
} from "../shared/kumiro-icons";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

type IntegrationsTab = "chat" | "tools" | "api";

function parseAllowlist(rawList?: string[], rawJson?: string): string[] {
  if (Array.isArray(rawList)) return rawList;
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseEvents(rawEvents?: string[], rawJson?: string): string[] {
  if (Array.isArray(rawEvents)) return rawEvents;
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

const TS_SDK_SNIPPET = `import { KumiroClient } from "@kumiro/sdk";

const client = new KumiroClient({
  baseUrl: "https://api.kumiro.example",
  token: "placeholder-api-key",
});

const status = await client.getStatus();
const hooks = await client.listWebhooks();`;

const PY_SDK_SNIPPET = `from kumiro_sdk import KumiroClient

client = KumiroClient(
    base_url="https://api.kumiro.example",
    token="placeholder-api-key",
)

status = client.get_status()
hooks = client.list_webhooks()`;

export function W5IntegrationsPage() {
  const { orgId, rooms } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [activeTab, setActiveTab] = useState<IntegrationsTab>("chat");
  const [selectedRoomId, setSelectedRoomId] = useState("");
  const [employees, setEmployees] = useState<Array<{ id: string; display_name: string }>>([]);
  const [roomMemberIds, setRoomMemberIds] = useState<string[] | null>(null);
  const [featureDisabledByTab, setFeatureDisabledByTab] = useState<
    Record<IntegrationsTab, boolean>
  >({
    chat: false,
    tools: false,
    api: false,
  });

  // Chat connectors state
  const [chatConnectors, setChatConnectors] = useState<ChatConnectorRecord[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [chatChannel, setChatChannel] = useState<ChatChannel>("slack");
  const [chatTarget, setChatTarget] = useState("");
  const [chatEmployeeId, setChatEmployeeId] = useState("");
  const [chatSecret, setChatSecret] = useState("");
  const [chatOutboundCredential, setChatOutboundCredential] = useState("");
  const [chatWakePolicy, setChatWakePolicy] = useState<ChatWakePolicy>("allowlist");
  const [chatAllowlist, setChatAllowlist] = useState("");
  const [creatingChat, setCreatingChat] = useState(false);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);

  // Tool connectors state
  const [toolConnectors, setToolConnectors] = useState<ToolConnectorRecord[]>([]);
  const [loadingTools, setLoadingTools] = useState(false);
  const [toolProvider, setToolProvider] = useState<ToolProvider>("github");
  const [toolMode, setToolMode] = useState<ToolConnectorMode>("read_write");
  const [toolTargetRef, setToolTargetRef] = useState("");
  const [toolSecret, setToolSecret] = useState("");
  const [creatingTool, setCreatingTool] = useState(false);
  const [syncingToolId, setSyncingToolId] = useState<string | null>(null);
  const [deletingToolId, setDeletingToolId] = useState<string | null>(null);
  const [lastSyncByTool, setLastSyncByTool] = useState<Record<string, ToolSyncDeliveryRecord>>({});

  // Public API & webhooks state
  const [webhooks, setWebhooks] = useState<PublicWebhookRecord[]>([]);
  const [loadingWebhooks, setLoadingWebhooks] = useState(false);
  const [webhookName, setWebhookName] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [webhookEvents, setWebhookEvents] = useState("room.message,task.updated");
  const [creatingWebhook, setCreatingWebhook] = useState(false);
  const [deletingWebhookId, setDeletingWebhookId] = useState<string | null>(null);
  const [testingWebhookId, setTestingWebhookId] = useState<string | null>(null);
  const [lastTestByWebhook, setLastTestByWebhook] = useState<
    Record<string, PublicWebhookTestResult>
  >({});
  const [createdWebhookSecret, setCreatedWebhookSecret] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const openApiUrl = useMemo(() => publicOpenApiUrl(), []);

  const selectableAgents = useMemo(() => {
    if (!roomMemberIds || roomMemberIds.length === 0) {
      return employees;
    }
    const allowed = new Set(roomMemberIds);
    return employees.filter((emp) => allowed.has(emp.id));
  }, [employees, roomMemberIds]);

  useEffect(() => {
    document.title = `${t.w5.integrationsTitle} - Kumiro Console`;
  }, [t.w5.integrationsTitle]);

  useEffect(() => {
    if (rooms.length === 0) return;
    if (!selectedRoomId || !rooms.some((r) => r.id === selectedRoomId)) {
      setSelectedRoomId(rooms[0]?.id ?? "");
    }
  }, [rooms, selectedRoomId]);

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    listEmployees(orgId)
      .then((res) => {
        if (cancelled) return;
        const list = (res.items ?? [])
          .filter((e) => !e.status || e.status === "active")
          .map((e) => ({ id: e.id, display_name: e.display_name }));
        setEmployees(list);
      })
      .catch(() => {
        if (!cancelled) setEmployees([]);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  useEffect(() => {
    if (!orgId || !selectedRoomId) {
      setRoomMemberIds(null);
      return;
    }
    let cancelled = false;
    setRoomMemberIds(null);
    getRoomSnapshot(orgId, selectedRoomId)
      .then((snap) => {
        if (cancelled) return;
        const snapMembers =
          Array.isArray(snap?.members) && snap.members.length > 0
            ? snap.members
            : Array.isArray(snap?.room?.members) && snap.room.members.length > 0
              ? snap.room.members
              : null;
        if (!snapMembers) {
          setRoomMemberIds(null);
          return;
        }
        const activeIds = snapMembers
          .filter((m) => !m.status || m.status === "active")
          .map((m) => m.employee_id ?? m.id ?? "")
          .filter((id) => id.length > 0);
        setRoomMemberIds(activeIds.length > 0 ? activeIds : null);
      })
      .catch(() => {
        if (!cancelled) setRoomMemberIds(null);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, selectedRoomId]);

  useEffect(() => {
    if (selectableAgents.length === 0) return;
    if (!chatEmployeeId || !selectableAgents.some((emp) => emp.id === chatEmployeeId)) {
      setChatEmployeeId(selectableAgents[0]!.id);
    }
  }, [selectableAgents, chatEmployeeId]);

  const loadRoomConnectors = useCallback(
    async (roomId: string) => {
      if (!orgId || !roomId) return;
      setLoadingChat(true);
      setLoadingTools(true);
      setFeatureDisabledByTab((prev) => ({ ...prev, chat: false, tools: false }));
      try {
        const [chatRes, toolRes] = await Promise.allSettled([
          listChatConnectors(orgId, roomId),
          listToolConnectors(orgId, roomId),
        ]);
        const chatDisabled =
          chatRes.status === "rejected" && isW5FeatureDisabledError(chatRes.reason);
        const toolsDisabled =
          toolRes.status === "rejected" && isW5FeatureDisabledError(toolRes.reason);

        if (chatRes.status === "fulfilled") {
          setChatConnectors(chatRes.value.connectors);
        } else {
          setChatConnectors([]);
          if (!chatDisabled) {
            pushToast({
              tone: "error",
              title: errorText(chatRes.reason, "Failed to load chat connectors"),
            });
          }
        }

        if (toolRes.status === "fulfilled") {
          setToolConnectors(toolRes.value.connectors);
        } else {
          setToolConnectors([]);
          if (!toolsDisabled) {
            pushToast({
              tone: "error",
              title: errorText(toolRes.reason, "Failed to load tool connectors"),
            });
          }
        }

        setFeatureDisabledByTab((prev) => ({
          ...prev,
          chat: chatDisabled,
          tools: toolsDisabled,
        }));
      } finally {
        setLoadingChat(false);
        setLoadingTools(false);
      }
    },
    [orgId, pushToast],
  );

  const loadPublicApi = useCallback(async () => {
    setLoadingWebhooks(true);
    setFeatureDisabledByTab((prev) => ({ ...prev, api: false }));
    try {
      const res = await listPublicWebhooks(orgId);
      setWebhooks(res.webhooks);
    } catch (err) {
      if (isW5FeatureDisabledError(err)) {
        setFeatureDisabledByTab((prev) => ({ ...prev, api: true }));
        setWebhooks([]);
      } else {
        pushToast({ tone: "error", title: errorText(err, "Failed to load webhooks") });
      }
    } finally {
      setLoadingWebhooks(false);
    }
  }, [orgId, pushToast]);

  useEffect(() => {
    if (selectedRoomId) {
      void loadRoomConnectors(selectedRoomId);
    }
  }, [selectedRoomId, loadRoomConnectors]);

  useEffect(() => {
    if (activeTab === "api") {
      void loadPublicApi();
    }
  }, [activeTab, loadPublicApi]);

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
    } catch {
      // Clipboard may be unavailable in headless tests; still mark copied state cleanly.
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
  };

  const handleProviderChange = (next: ToolProvider) => {
    setToolProvider(next);
    if (next === "figma") {
      setToolMode("read_only");
    }
  };

  const handleCreateChatConnector = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId) return;
    const empId = chatEmployeeId.trim();
    const target = chatTarget.trim();
    const trimmedSecret = chatSecret.trim();
    const trimmedOutbound = chatOutboundCredential.trim();
    if (!empId || !target || trimmedSecret.length < 8) {
      pushToast({
        tone: "error",
        title: "Signing secret (>= 8 characters) is required.",
      });
      return;
    }
    if (trimmedOutbound.length > 0 && trimmedOutbound.length < 8) {
      pushToast({
        tone: "error",
        title: "Outbound bot token must be at least 8 characters when provided.",
      });
      return;
    }
    setCreatingChat(true);
    try {
      const allowlist = chatAllowlist
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await createChatConnector(orgId, selectedRoomId, {
        employee_id: empId,
        channel: chatChannel,
        external_target_id: target,
        signing_secret: trimmedSecret,
        ...(trimmedOutbound ? { outbound_token: trimmedOutbound } : {}),
        wake_policy: chatWakePolicy,
        sender_allowlist: allowlist,
      });
      setChatConnectors((prev) => [
        res.connector,
        ...prev.filter((c) => c.id !== res.connector.id),
      ]);
      setChatTarget("");
      setChatSecret("");
      setChatOutboundCredential("");
      setChatAllowlist("");
      pushToast({ tone: "success", title: "Chat connector saved" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to save chat connector") });
    } finally {
      setCreatingChat(false);
    }
  };

  const handleDeleteChatConnector = async (connectorId: string) => {
    if (!orgId || !selectedRoomId) return;
    setDeletingChatId(connectorId);
    try {
      await deleteChatConnector(orgId, selectedRoomId, connectorId);
      setChatConnectors((prev) => prev.filter((c) => c.id !== connectorId));
      pushToast({ tone: "success", title: "Chat connector removed" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to remove chat connector") });
    } finally {
      setDeletingChatId(null);
    }
  };

  const handleCreateToolConnector = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId) return;
    const targetRef = toolTargetRef.trim();
    if (!targetRef) return;
    const trimmedToolSecret = toolSecret.trim();
    if (trimmedToolSecret.length > 0 && trimmedToolSecret.length < 8) {
      pushToast({
        tone: "error",
        title: "Signing secret must be at least 8 characters when provided.",
      });
      return;
    }
    const effectiveMode: ToolConnectorMode = toolProvider === "figma" ? "read_only" : toolMode;
    setCreatingTool(true);
    try {
      const res = await createToolConnector(orgId, selectedRoomId, {
        provider: toolProvider,
        mode: effectiveMode,
        target_ref: targetRef,
        signing_secret: trimmedToolSecret || undefined,
      });
      setToolConnectors((prev) => [
        res.connector,
        ...prev.filter((c) => c.id !== res.connector.id),
      ]);
      setToolTargetRef("");
      setToolSecret("");
      pushToast({ tone: "success", title: "Tool connector added" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to add tool connector") });
    } finally {
      setCreatingTool(false);
    }
  };

  const handleDeleteToolConnector = async (connectorId: string) => {
    if (!orgId || !selectedRoomId) return;
    setDeletingToolId(connectorId);
    try {
      await deleteToolConnector(orgId, selectedRoomId, connectorId);
      setToolConnectors((prev) => prev.filter((c) => c.id !== connectorId));
      setLastSyncByTool((prev) => {
        const next = { ...prev };
        delete next[connectorId];
        return next;
      });
      pushToast({ tone: "success", title: "Tool connector removed" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to remove tool connector") });
    } finally {
      setDeletingToolId(null);
    }
  };

  const handleSyncToolConnector = async (connectorId: string) => {
    if (!orgId || !selectedRoomId) return;
    setSyncingToolId(connectorId);
    try {
      const res = await syncToolConnector(orgId, selectedRoomId, connectorId);
      if (res.delivery) {
        setLastSyncByTool((prev) => ({ ...prev, [connectorId]: res.delivery! }));
      }
      if (res.connector) {
        setToolConnectors((prev) =>
          prev.map((c) => (c.id === res.connector!.id ? res.connector! : c)),
        );
      }
      pushToast({ tone: "success", title: "Sync dispatched" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Sync failed") });
    } finally {
      setSyncingToolId(null);
    }
  };

  const handleCreateWebhook = async (e: FormEvent) => {
    e.preventDefault();
    const name = webhookName.trim();
    const url = webhookUrl.trim();
    if (!name || !url) return;
    const trimmedWhSecret = webhookSecret.trim();
    if (trimmedWhSecret.length > 0 && trimmedWhSecret.length < 16) {
      pushToast({
        tone: "error",
        title: "Webhook signing secret must be at least 16 characters when provided.",
      });
      return;
    }
    setCreatingWebhook(true);
    try {
      const events = webhookEvents
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await createPublicWebhook({
        org_id: orgId,
        name,
        target_url: url,
        signing_secret: trimmedWhSecret || undefined,
        events: events.length > 0 ? events : ["room.message", "task.updated"],
      });
      setWebhooks((prev) => [res.webhook, ...prev.filter((w) => w.id !== res.webhook.id)]);
      if (res.signing_secret) {
        setCreatedWebhookSecret(res.signing_secret);
      }
      setWebhookName("");
      setWebhookUrl("");
      setWebhookSecret("");
      pushToast({ tone: "success", title: "Webhook created" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to create webhook") });
    } finally {
      setCreatingWebhook(false);
    }
  };

  const handleDeleteWebhook = async (webhookId: string) => {
    if (!orgId) return;
    setDeletingWebhookId(webhookId);
    try {
      await deletePublicWebhook(orgId, webhookId);
      setWebhooks((prev) => prev.filter((w) => w.id !== webhookId));
      setLastTestByWebhook((prev) => {
        const next = { ...prev };
        delete next[webhookId];
        return next;
      });
      pushToast({ tone: "success", title: "Webhook removed" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to remove webhook") });
    } finally {
      setDeletingWebhookId(null);
    }
  };

  const handleTestWebhook = async (webhookId: string) => {
    if (!orgId) return;
    setTestingWebhookId(webhookId);
    try {
      const res = await testPublicWebhook(orgId, webhookId);
      setLastTestByWebhook((prev) => ({ ...prev, [webhookId]: res }));
      if (res.ok === false || res.delivered === false) {
        pushToast({ tone: "error", title: "Webhook test delivery failed" });
      } else {
        pushToast({ tone: "success", title: "Test webhook delivered" });
      }
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Webhook test failed") });
    } finally {
      setTestingWebhookId(null);
    }
  };

  const handleRefresh = () => {
    if (activeTab === "api") {
      void loadPublicApi();
    } else if (selectedRoomId) {
      void loadRoomConnectors(selectedRoomId);
    }
  };

  const isFigma = toolProvider === "figma";

  return (
    <div className="mx-auto w-full max-w-[1280px] min-w-0 space-y-5 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <ProtocolWebhookIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11.5px] font-semibold text-[var(--k-accent)]">
              <Plug className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate font-mono uppercase tracking-wider">
                Connectors & Public API
              </span>
            </div>
            <h1 className="mt-0.5 text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)] break-words">
              {t.w5.integrationsTitle}
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)] break-words">
              {t.w5.integrationsSubtitle}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="w5-room-select"
            className="font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
          >
            {t.w5.selectRoom}
          </label>
          <select
            id="w5-room-select"
            aria-label={t.w5.selectRoom}
            value={selectedRoomId}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            className="min-h-[44px] max-w-[190px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[13px] font-medium text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
          >
            {rooms.length === 0 ? (
              <option value="">No rooms</option>
            ) : (
              rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  #{r.name}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            onClick={handleRefresh}
            aria-label="Refresh integrations"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Section Tabs */}
      <div
        role="tablist"
        aria-label="Integrations sections"
        className="flex flex-wrap items-center gap-1.5 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1.5"
      >
        <button
          type="button"
          role="tab"
          data-testid="w5-tab-chat"
          aria-selected={activeTab === "chat"}
          onClick={() => setActiveTab("chat")}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-[10px] border px-4 py-1.5 text-[13px] font-semibold transition-all duration-[var(--k-motion-fast)] ${
            activeTab === "chat"
              ? "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
              : "border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          }`}
        >
          <MessageSquare className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t.w5.chatTab}</span>
          <Badge tone={activeTab === "chat" ? "accent" : "neutral"}>{chatConnectors.length}</Badge>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="w5-tab-tools"
          aria-selected={activeTab === "tools"}
          onClick={() => setActiveTab("tools")}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-[10px] border px-4 py-1.5 text-[13px] font-semibold transition-all duration-[var(--k-motion-fast)] ${
            activeTab === "tools"
              ? "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
              : "border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          }`}
        >
          <Wrench className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t.w5.toolsTab}</span>
          <Badge tone={activeTab === "tools" ? "accent" : "neutral"}>{toolConnectors.length}</Badge>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="w5-tab-api"
          aria-selected={activeTab === "api"}
          onClick={() => setActiveTab("api")}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-[10px] border px-4 py-1.5 text-[13px] font-semibold transition-all duration-[var(--k-motion-fast)] ${
            activeTab === "api"
              ? "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
              : "border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          }`}
        >
          <Webhook className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t.w5.apiTab}</span>
          <Badge tone={activeTab === "api" ? "accent" : "neutral"}>{webhooks.length}</Badge>
        </button>
      </div>

      {featureDisabledByTab[activeTab] && (
        <div
          role="status"
          data-testid="w5-feature-disabled-banner"
          className="flex items-start gap-3 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3.5 text-[13.5px] text-[var(--k-text-secondary)]"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-warning)]"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="font-medium text-[var(--k-text)]">W5 Integrations Disabled</div>
            <p className="mt-0.5 mb-0 text-[13px] text-[var(--k-text-muted)]">
              Enable W5 integration feature flags to activate room connectors and public webhooks.
            </p>
          </div>
        </div>
      )}

      {/* TAB 1: CHAT CONNECTORS — Data-First 2-Column Grid (Cards FIRST in xl:col-span-8, Form Rail in xl:col-span-4) */}
      {activeTab === "chat" && (
        <section className="min-w-0">
          {!selectedRoomId ? (
            <EmptyState title={t.w5.chatTab} description={t.w5.noRoomSelected} />
          ) : (
            <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-12">
              {/* Primary Data Canvas FIRST */}
              <div className="min-w-0 space-y-3 xl:col-span-8">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    <ProtocolLocalBridgeIcon size={15} className="text-[var(--k-accent)]" />
                    <span>Active Chat Connectors ({chatConnectors.length})</span>
                  </div>
                </div>

                {loadingChat ? (
                  <SkeletonRows rows={3} />
                ) : chatConnectors.length === 0 ? (
                  <EmptyState title={t.w5.chatTab} description={t.w5.emptyConnectors} />
                ) : (
                  <div
                    className={`grid min-w-0 grid-cols-1 gap-4 ${
                      chatConnectors.length > 1 ? "md:grid-cols-2" : ""
                    }`}
                  >
                    {chatConnectors.map((conn) => {
                      const allowlist = parseAllowlist(
                        conn.sender_allowlist,
                        conn.sender_allowlist_json,
                      );
                      return (
                        <article
                          key={conn.id}
                          data-testid={`chat-connector-card-${conn.id}`}
                          className="flex min-w-0 flex-col justify-between gap-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] transition-all hover:border-[var(--k-accent-border)]"
                        >
                          <div className="min-w-0 space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <Badge tone="accent">{conn.channel}</Badge>
                                <span className="font-mono text-[13px] font-semibold text-[var(--k-text)] break-all">
                                  {conn.external_target_id}
                                </span>
                              </div>
                              <Badge tone={conn.status === "active" ? "success" : "neutral"}>
                                {conn.status}
                              </Badge>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                              <Badge tone="violet">{`wake: ${conn.wake_policy}`}</Badge>
                              <Badge tone="neutral">{`agent: ${conn.employee_id}`}</Badge>
                              {conn.secret_hint && (
                                <Badge tone="neutral">
                                  <KeyRound className="h-3 w-3" aria-hidden="true" />
                                  {conn.secret_hint}
                                </Badge>
                              )}
                            </div>

                            {allowlist.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 text-[11.5px]">
                                {allowlist.map((sender) => (
                                  <Badge key={`${conn.id}-${sender}`} tone="neutral">
                                    {sender}
                                  </Badge>
                                ))}
                              </div>
                            )}

                            {conn.inbound_url && (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[11.5px]">
                                <code
                                  data-testid={`chat-connector-inbound-url-${conn.id}`}
                                  className="min-w-0 flex-1 break-all font-mono text-[var(--k-text-secondary)]"
                                >
                                  {conn.inbound_url}
                                </code>
                                <button
                                  type="button"
                                  data-testid={`copy-chat-inbound-url-${conn.id}`}
                                  aria-label={`Copy inbound URL for ${conn.external_target_id}`}
                                  onClick={() =>
                                    void handleCopy(`chat-inbound-${conn.id}`, conn.inbound_url!)
                                  }
                                  className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--k-text)]"
                                >
                                  {copiedKey === `chat-inbound-${conn.id}` ? (
                                    <Check
                                      className="h-3 w-3 text-[var(--k-success)]"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy className="h-3 w-3" aria-hidden="true" />
                                  )}
                                  <span>
                                    {copiedKey === `chat-inbound-${conn.id}`
                                      ? t.w5.copiedBtn
                                      : t.w5.copyBtn}
                                  </span>
                                </button>
                              </div>
                            )}
                          </div>

                          <div className="flex justify-end border-t border-[var(--k-border-subtle)] pt-3">
                            <button
                              type="button"
                              disabled={deletingChatId === conn.id}
                              data-testid={`delete-chat-connector-${conn.id}`}
                              onClick={() => void handleDeleteChatConnector(conn.id)}
                              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{t.w5.deleteBtn}</span>
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Sticky Right Rail: Add Chat Connector */}
              <form
                onSubmit={handleCreateChatConnector}
                className="min-w-0 space-y-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] xl:sticky xl:top-4 xl:col-span-4"
              >
                <div className="flex items-center gap-2">
                  <Plus className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
                  <h2 className="m-0 text-[15px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                    {t.w5.addChatConnector}
                  </h2>
                </div>
                <div className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-channel"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.channelLabel}
                    </label>
                    <select
                      id="w5-chat-channel"
                      value={chatChannel}
                      onChange={(e) => setChatChannel(e.target.value as ChatChannel)}
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    >
                      {CHAT_CHANNELS.map((ch) => (
                        <option key={ch} value={ch}>
                          {ch}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-target"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.targetLabel}
                    </label>
                    <input
                      id="w5-chat-target"
                      type="text"
                      required
                      value={chatTarget}
                      onChange={(e) => setChatTarget(e.target.value)}
                      placeholder="#room-alerts or C012345"
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-agent"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.agentLabel}
                    </label>
                    {selectableAgents.length > 0 ? (
                      <select
                        id="w5-chat-agent"
                        value={chatEmployeeId}
                        onChange={(e) => setChatEmployeeId(e.target.value)}
                        className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        {selectableAgents.map((emp) => (
                          <option key={emp.id} value={emp.id}>
                            {emp.display_name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="w5-chat-agent"
                        type="text"
                        required
                        value={chatEmployeeId}
                        onChange={(e) => setChatEmployeeId(e.target.value)}
                        placeholder="emp_placeholder_01"
                        className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    )}
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-wake"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.wakePolicyLabel}
                    </label>
                    <select
                      id="w5-chat-wake"
                      value={chatWakePolicy}
                      onChange={(e) => setChatWakePolicy(e.target.value as ChatWakePolicy)}
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    >
                      {CHAT_WAKE_POLICIES.map((wp) => (
                        <option key={wp} value={wp}>
                          {wp}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-allowlist"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.allowlistLabel}
                    </label>
                    <input
                      id="w5-chat-allowlist"
                      type="text"
                      value={chatAllowlist}
                      onChange={(e) => setChatAllowlist(e.target.value)}
                      placeholder="u_101, u_102"
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-secret"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.secretLabel}
                    </label>
                    <input
                      id="w5-chat-secret"
                      type="password"
                      required
                      minLength={8}
                      value={chatSecret}
                      onChange={(e) => setChatSecret(e.target.value)}
                      placeholder="Enter channel signing secret (>= 8 chars)"
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-chat-outbound-token"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      Outbound Bot Token (optional)
                    </label>
                    <input
                      id="w5-chat-outbound-token"
                      type="password"
                      minLength={chatOutboundCredential.trim().length > 0 ? 8 : undefined}
                      value={chatOutboundCredential}
                      onChange={(e) => setChatOutboundCredential(e.target.value)}
                      placeholder="placeholder-outbound-bot-token"
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={creatingChat}
                  data-testid="submit-chat-connector"
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  <span>{t.w5.addChatConnector}</span>
                </button>
              </form>
            </div>
          )}
        </section>
      )}

      {/* TAB 2: TOOL CONNECTORS — Data-First 2-Column Grid (Cards FIRST in xl:col-span-8, Form Rail in xl:col-span-4) */}
      {activeTab === "tools" && (
        <section className="min-w-0">
          {!selectedRoomId ? (
            <EmptyState title={t.w5.toolsTab} description={t.w5.noRoomSelected} />
          ) : (
            <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-12">
              {/* Primary Data Canvas FIRST */}
              <div className="min-w-0 space-y-3 xl:col-span-8">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    <ProtocolMcpIcon size={15} className="text-[var(--k-accent)]" />
                    <span>Active Tool Connectors ({toolConnectors.length})</span>
                  </div>
                </div>

                {loadingTools ? (
                  <SkeletonRows rows={3} />
                ) : toolConnectors.length === 0 ? (
                  <EmptyState title={t.w5.toolsTab} description={t.w5.emptyConnectors} />
                ) : (
                  <div
                    className={`grid min-w-0 grid-cols-1 gap-4 ${
                      toolConnectors.length > 1 ? "md:grid-cols-2" : ""
                    }`}
                  >
                    {toolConnectors.map((conn) => {
                      const lastSync = lastSyncByTool[conn.id];
                      return (
                        <article
                          key={conn.id}
                          data-testid={`tool-connector-card-${conn.id}`}
                          className="flex min-w-0 flex-col justify-between gap-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] transition-all hover:border-[var(--k-accent-border)]"
                        >
                          <div className="min-w-0 space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <Badge tone="accent">{conn.provider}</Badge>
                                <Badge tone={conn.mode === "read_only" ? "warning" : "violet"}>
                                  {conn.mode}
                                </Badge>
                              </div>
                              <Badge tone={conn.status === "active" ? "success" : "neutral"}>
                                {conn.status}
                              </Badge>
                            </div>

                            <div className="font-mono text-[13px] font-semibold text-[var(--k-text)] break-all">
                              {conn.target_ref}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                              {conn.secret_hint && (
                                <Badge tone="neutral">
                                  <KeyRound className="h-3 w-3" aria-hidden="true" />
                                  {conn.secret_hint}
                                </Badge>
                              )}
                              {lastSync && (
                                <Badge
                                  tone={
                                    lastSync.status === "synced" || lastSync.status === "delivered"
                                      ? "success"
                                      : "warning"
                                  }
                                >
                                  {lastSync.status}
                                </Badge>
                              )}
                            </div>

                            {conn.inbound_url && (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[11.5px]">
                                <code
                                  data-testid={`tool-connector-inbound-url-${conn.id}`}
                                  className="min-w-0 flex-1 break-all font-mono text-[var(--k-text-secondary)]"
                                >
                                  {conn.inbound_url}
                                </code>
                                <button
                                  type="button"
                                  data-testid={`copy-tool-inbound-url-${conn.id}`}
                                  aria-label={`Copy inbound URL for ${conn.target_ref}`}
                                  onClick={() =>
                                    void handleCopy(`tool-inbound-${conn.id}`, conn.inbound_url!)
                                  }
                                  className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--k-text)]"
                                >
                                  {copiedKey === `tool-inbound-${conn.id}` ? (
                                    <Check
                                      className="h-3 w-3 text-[var(--k-success)]"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy className="h-3 w-3" aria-hidden="true" />
                                  )}
                                  <span>
                                    {copiedKey === `tool-inbound-${conn.id}`
                                      ? t.w5.copiedBtn
                                      : t.w5.copyBtn}
                                  </span>
                                </button>
                              </div>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--k-border-subtle)] pt-3">
                            <button
                              type="button"
                              disabled={syncingToolId === conn.id}
                              data-testid={`sync-tool-connector-${conn.id}`}
                              onClick={() => void handleSyncToolConnector(conn.id)}
                              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)] disabled:opacity-50"
                            >
                              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{t.w5.syncBtn}</span>
                            </button>
                            <button
                              type="button"
                              disabled={deletingToolId === conn.id}
                              data-testid={`delete-tool-connector-${conn.id}`}
                              onClick={() => void handleDeleteToolConnector(conn.id)}
                              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{t.w5.deleteBtn}</span>
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Sticky Right Rail: Add Tool Connector */}
              <form
                onSubmit={handleCreateToolConnector}
                className="min-w-0 space-y-3.5 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 xl:sticky xl:top-4 xl:col-span-4"
              >
                <div className="flex items-center gap-2">
                  <Plus className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
                  <h2 className="m-0 text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                    {t.w5.addToolConnector}
                  </h2>
                </div>
                <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-1">
                  <div className="min-w-0">
                    <label
                      htmlFor="w5-tool-provider"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.providerLabel}
                    </label>
                    <select
                      id="w5-tool-provider"
                      value={toolProvider}
                      onChange={(e) => handleProviderChange(e.target.value as ToolProvider)}
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    >
                      {TOOL_PROVIDERS.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-tool-mode"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.modeLabel}
                    </label>
                    <select
                      id="w5-tool-mode"
                      value={isFigma ? "read_only" : toolMode}
                      disabled={isFigma}
                      onChange={(e) => setToolMode(e.target.value as ToolConnectorMode)}
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] disabled:opacity-70"
                    >
                      {TOOL_MODES.map((m) => (
                        <option key={m} value={m} disabled={isFigma && m !== "read_only"}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-tool-target"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.targetRefLabel}
                    </label>
                    <input
                      id="w5-tool-target"
                      type="text"
                      required
                      value={toolTargetRef}
                      onChange={(e) => setToolTargetRef(e.target.value)}
                      placeholder="org/repo or file_key"
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>

                  <div className="min-w-0">
                    <label
                      htmlFor="w5-tool-secret"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      {t.w5.secretLabel}
                    </label>
                    <input
                      id="w5-tool-secret"
                      type="password"
                      minLength={toolSecret.trim().length > 0 ? 8 : undefined}
                      value={toolSecret}
                      onChange={(e) => setToolSecret(e.target.value)}
                      placeholder="placeholder-tool-secret"
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>
                </div>

                {isFigma && (
                  <div
                    role="status"
                    data-testid="figma-readonly-notice"
                    className="flex items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] text-[var(--k-text-secondary)]"
                  >
                    <Lock
                      className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]"
                      aria-hidden="true"
                    />
                    <span>{t.w5.figmaReadOnlyNote}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={creatingTool}
                  data-testid="submit-tool-connector"
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  <span>{t.w5.addToolConnector}</span>
                </button>
              </form>
            </div>
          )}
        </section>
      )}

      {/* TAB 3: PUBLIC API & SDKS — Data-First 2-Column Grid (Webhooks FIRST in xl:col-span-8, Form Rail in xl:col-span-4) */}
      {activeTab === "api" && (
        <section className="min-w-0 space-y-5">
          {/* OpenAPI Spec Card */}
          <div className="min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="m-0 text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                  {t.w5.openApiLabel}
                </h2>
                <p
                  data-testid="w5-openapi-url"
                  className="mt-1 mb-0 font-mono text-[12.5px] text-[var(--k-text-secondary)] break-all"
                >
                  {openApiUrl}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopy("openapi", openApiUrl)}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)]"
                >
                  {copiedKey === "openapi" ? (
                    <Check className="h-3.5 w-3.5 text-[var(--k-success)]" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedKey === "openapi" ? t.w5.copiedBtn : t.w5.copyBtn}</span>
                </button>
                <a
                  href={openApiUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>/v1/openapi.json</span>
                </a>
              </div>
            </div>
          </div>

          {/* 2-Column Data-First Webhooks Grid */}
          <div className="grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-12">
            {/* Active Webhooks FIRST */}
            <div className="min-w-0 space-y-3 xl:col-span-8">
              <div className="flex items-center gap-2 font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                <ProtocolWebhookIcon size={15} className="text-[var(--k-accent)]" />
                <span>Active Public Webhooks ({webhooks.length})</span>
              </div>

              {loadingWebhooks ? (
                <SkeletonRows rows={2} />
              ) : webhooks.length === 0 ? (
                <EmptyState title={t.w5.webhooksTitle} description={t.w5.emptyWebhooks} />
              ) : (
                <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
                  {webhooks.map((wh) => {
                    const events = parseEvents(wh.events, wh.events_json);
                    const lastTest = lastTestByWebhook[wh.id];
                    return (
                      <article
                        key={wh.id}
                        data-testid={`public-webhook-card-${wh.id}`}
                        className="flex min-w-0 flex-col justify-between gap-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] transition-all hover:border-[var(--k-accent-border)]"
                      >
                        <div className="min-w-0 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[14.5px] font-semibold text-[var(--k-text)] break-words">
                              {wh.name}
                            </span>
                            <Badge tone={wh.status === "active" ? "success" : "neutral"}>
                              {wh.status}
                            </Badge>
                          </div>
                          <div className="font-mono text-[12px] text-[var(--k-text-secondary)] break-all">
                            {wh.target_url}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {events.map((ev) => (
                              <Badge key={`${wh.id}-${ev}`} tone="accent">
                                {ev}
                              </Badge>
                            ))}
                            {wh.secret_hint && <Badge tone="neutral">{wh.secret_hint}</Badge>}
                            {lastTest && (
                              <Badge
                                tone={
                                  lastTest.ok !== false && lastTest.delivered !== false
                                    ? "success"
                                    : "warning"
                                }
                              >
                                {lastTest.ok !== false && lastTest.delivered !== false
                                  ? "delivered"
                                  : "test_failed"}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--k-border-subtle)] pt-3">
                          <button
                            type="button"
                            disabled={testingWebhookId === wh.id}
                            data-testid={`test-public-webhook-${wh.id}`}
                            onClick={() => void handleTestWebhook(wh.id)}
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)] disabled:opacity-50"
                          >
                            <Send className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Test</span>
                          </button>
                          <button
                            type="button"
                            disabled={deletingWebhookId === wh.id}
                            data-testid={`delete-public-webhook-${wh.id}`}
                            onClick={() => void handleDeleteWebhook(wh.id)}
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t.w5.deleteBtn}</span>
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Sticky Right Rail: Add Public Webhook */}
            <form
              onSubmit={handleCreateWebhook}
              className="min-w-0 space-y-3.5 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 xl:sticky xl:top-4 xl:col-span-4"
            >
              <div className="flex items-center gap-2">
                <Plus className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
                <h2 className="m-0 text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                  {t.w5.webhooksTitle}
                </h2>
              </div>
              <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-1">
                <div className="min-w-0">
                  <label
                    htmlFor="w5-wh-name"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    {t.w5.webhookNameLabel}
                  </label>
                  <input
                    id="w5-wh-name"
                    type="text"
                    required
                    value={webhookName}
                    onChange={(e) => setWebhookName(e.target.value)}
                    placeholder="Room Event Hook"
                    className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="w5-wh-url"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    {t.w5.webhookUrlLabel}
                  </label>
                  <input
                    id="w5-wh-url"
                    type="url"
                    required
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://hooks.kumiro.example/v1"
                    className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="w5-wh-events"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    {t.w5.webhookEventsLabel}
                  </label>
                  <input
                    id="w5-wh-events"
                    type="text"
                    value={webhookEvents}
                    onChange={(e) => setWebhookEvents(e.target.value)}
                    placeholder="room.message,task.updated"
                    className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                  />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="w5-wh-secret"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    {t.w5.secretLabel}
                  </label>
                  <input
                    id="w5-wh-secret"
                    type="password"
                    minLength={webhookSecret.trim().length > 0 ? 16 : undefined}
                    value={webhookSecret}
                    onChange={(e) => setWebhookSecret(e.target.value)}
                    placeholder="placeholder-webhook-secret"
                    className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={creatingWebhook}
                data-testid="submit-public-webhook"
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t.w5.addWebhook}</span>
              </button>

              {createdWebhookSecret && (
                <div
                  data-testid="w5-webhook-created-secret"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-3 text-[12px] text-[var(--k-text)]"
                >
                  <code className="break-all font-mono">{createdWebhookSecret}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy("whsec", createdWebhookSecret)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-semibold"
                  >
                    {copiedKey === "whsec" ? t.w5.copiedBtn : t.w5.copyBtn}
                  </button>
                </div>
              )}
            </form>
          </div>

          {/* Quick TS / Python SDK Snippets */}
          <div className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
            <h2 className="m-0 text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
              {t.w5.sdkSnippetsTitle}
            </h2>
            <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="min-w-0 space-y-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[12px] font-semibold text-[var(--k-text)]">
                    TypeScript
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy("ts", TS_SDK_SNIPPET)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-text)]"
                  >
                    {copiedKey === "ts" ? (
                      <Check className="h-3.5 w-3.5 text-[var(--k-success)]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{copiedKey === "ts" ? t.w5.copiedBtn : t.w5.copyBtn}</span>
                  </button>
                </div>
                <pre className="m-0 max-w-full overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-text-secondary)]">
                  <code>{TS_SDK_SNIPPET}</code>
                </pre>
              </div>

              <div className="min-w-0 space-y-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[12px] font-semibold text-[var(--k-text)]">
                    Python
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy("py", PY_SDK_SNIPPET)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-text)]"
                  >
                    {copiedKey === "py" ? (
                      <Check className="h-3.5 w-3.5 text-[var(--k-success)]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{copiedKey === "py" ? t.w5.copiedBtn : t.w5.copyBtn}</span>
                  </button>
                </div>
                <pre className="m-0 max-w-full overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-text-secondary)]">
                  <code>{PY_SDK_SNIPPET}</code>
                </pre>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

export default W5IntegrationsPage;
