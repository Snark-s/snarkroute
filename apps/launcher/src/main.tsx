import { ComputerProfiles } from "./ComputerProfiles";
import { WorkshopCommand } from "./WorkshopCommand";
import { openBoojumRoute } from "./boojumProject";
import { projectPreset, type ProjectLink } from "./projectLinks";
import { WorkshopProjects, type WorkshopProject } from "./WorkshopProjects";
import { WorkshopToolsCatalog, type CatalogEntry } from "./WorkshopToolsCatalog";
import { WorkshopPerformance } from "./WorkshopPerformance";
import { BookOpen, ChevronDown, FolderOpen, Library, ListTodo, Search, Settings, Wrench, Rss } from "lucide-react";
import { ownerPrompt, useOwnerSession, redeemOwnerCode, requestOwnerLogin, workshopRequest } from "./ownerSession";
import { useDeckReading } from "./useDeckReading";
import { WorkshopPanelActivity, useWorkshopResource, usePanelPolling } from "./workshopActivity";
import { readWorkshopJson, humanError } from "./workshopResource";
import { LatestResults, NewOrder } from "./TaskDesk";
import { WorkshopDataNotice } from "./WorkshopDataNotice";
import "./workshopDesk.css";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeft, ArrowRight, ArrowUpRight, Brain, CheckCircle2, Circle, Clock3, LoaderCircle, Paperclip, Pause, Play, Plus, RotateCcw, Send, Sparkles, Square, SquareTerminal, Trash2, X } from "lucide-react";
import { ApiRequestError, codexRetryFromError, confirmedCodexNotice, type CodexHandoffRetry, type CodexHandoffSuccess } from "./codexHandoff";
import { parsePersonaModelPreferences, type AutoStrategy } from "./personaModelPreferences";
import "./styles.css";
import { SnarkSculptPage } from "./SnarkSculptPage";
import { RestartSnarkRoute } from "./RestartSnarkRoute";
import { ComputerResources } from "./ComputerResources";
import { ProjectPublisherCard, ProjectPublisherControl } from "./ProjectPublisherControl";
import { SmsGatewayPanel } from "./SmsGatewayPanel";
import { AttentionBoard } from "./AttentionBoard";
import { useAttention } from "./useAttention";
import { useOwnerQuestionsInbox } from "./OwnerQuestionsPanel";
import { BeamishControl } from "./BeamishControl";
import { AppIcon, AutonomousAppCard } from "./AutonomousAppCard";
import { SnarkBridgeCard } from "./SnarkBridgeCard";
import { SnarkBrowserCard } from "./SnarkBrowserCard";
import { SnarkBrowserPage } from "./SnarkBrowserPage";
import { WorkshopVersions } from "./WorkshopVersions";
import { PatchyCard } from "./PatchyCard";
import { ImageLabCard, ImageLabPage } from "./ImageLabCard";
import { FreehandCard, FreehandPage } from "./FreehandCard";
import { DkNeuroCard } from "./DkNeuroCard";
import { DkNeuroLivePage } from "./DkNeuroLivePage";
import { FormaCard, FormaPage } from "./FormaCard";
import { WvyCard, WvyPage } from "./WvyCard";
import { AnymoveCard, AnymovePage } from "./AnymoveCard";
import { UnrealCard, UnrealPage } from "./UnrealPanel";
import { BackupCard } from "./BackupCard";
import { PultCard } from "./PultCard";
import { DesignosCard, DesignosPage } from "./DesignosCard";
import { UnlimitedSVGCard, UnlimitedSVGPage } from "./UnlimitedSVGCard";
import { EmberWorkshopTile, EmberWorkshopPage } from "./EmberWorkshopCard";
import { GeminiWorkshopTile, GeminiWorkshopPage } from "./GeminiWorkshopCard";
import { ModelCatalogCard } from "./ModelCatalogCard";
import { ProviderMoneyCard } from "./ProviderMoneyCard";
import { ProviderKeysCard } from "./ProviderKeysCard";
import { TechRadarCard } from "./TechRadarCard";
import { useSecretaryInbox } from "./SecretaryPanel";
import { useRemembered, useRememberedDetails } from "./remembered";
import { OwnerLibraries } from "./OwnerLibraries";
import { Manifestation } from "./Manifestation";
import { useBridgeInbox } from "./BridgePanel";
import { GoalsPanel, OwnerMailPanel } from "./GoalsPanel";
import { AgentOpsCard, AgentOpsPage, AgentOpsStatusBar, DesktopMemoryCard, DesktopMemoryPage, ownerHeaders, useAgentOpsStatus } from "./AgentOpsPanel";
import { BuzhaPage } from "./BuzhaPanel";
import { WhiteRabbitCard, WhiteRabbitPage } from "./WhiteRabbit";
import { TerminalPage, TerminalPanel, TerminalsButton, useServiceLogs, useTerminalContextMenu, showTerminal } from "./ServiceTerminals";

const apiBase = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:4317";

type AppCard = { external?: boolean; desktop?: boolean; managed?: boolean; pending?: number | null; id: string; name: string; description: string; url: string; running: boolean; status?: string; generating?: boolean; error?: string; accent: string; icon: string; controllable?: boolean };
type ProviderRoute = { provider: string; providerModelId: string; storedModelId?: string; inputTypes?: string[]; availability?: { status?: string; configured?: boolean } };
type Model = { id: string; canonicalModelId?: string; displayName: string; inputTypes?: string[]; providerRoutes?: ProviderRoute[] };
type AutoAttempt = { role: string; display_name?: string; model: string; provider: string; estimated_cost?: number | null; actual_cost?: number | null; result_status: string };
type AutoTrace = { auto_mode: true; strategy: AutoStrategy; attempts: AutoAttempt[]; escalations: Array<{ from?: { display_name?: string; model?: string }; to?: { display_name?: string; model?: string }; reason: string }>; total_cost: number; total_tokens: number; final_model?: { display_name?: string; model: string; provider: string; reason: string; estimated_cost?: number | null }; stop_reason?: string };
type Task = { task_id: string; objective: string; display_title?: string; status: string; phase: string; updated_at: string; last_response?: string; pending_action?: unknown; last_codex_handoff?: unknown; auto_trace?: AutoTrace; step: number };
type Project = { project_id: string; name: string; available: boolean; resources: Array<{ role: string; available: boolean; resolved_path?: string }> };
type ImageAttachment = { id: string; name: string; mimeType: string; dataBase64: string };
type ProgressEvent = { at: string; kind: string; message: string };
type RunJob = { jobId: string; taskId: string; status: "running" | "complete" | "failed" | "cancelled"; events: ProgressEvent[]; updatedAt: string; startedAt?: string; result?: { state?: Task }; error?: string };
type BonsaiStatus = { service: "Bonsai 2 27B"; status: "stopped" | "starting" | "loading" | "ready" | "error"; model_loaded: boolean; endpoint: string; model_id?: string; error?: string };
type LocalRuntime = { id: string; label: string; state: "stopped" | "starting" | "loading" | "ready" | "busy" | "error"; online: boolean; busy: boolean; resourceClaim: "none" | "resident" | "active" | "unknown"; control: { canStart: boolean; canStop: boolean }; detail?: string; discovered?: boolean; endpoint?: string };
type CozyClayControl = { ok: boolean; status: string; running: boolean; managed: boolean; error?: string };
type LocalRuntimeSnapshot = { capturedAt: string; gpu?: { name: string; totalMiB: number; usedMiB: number; freeMiB: number; utilizationPercent: number }; memory: { totalMiB: number; usedMiB: number; freeMiB: number }; runtimes: LocalRuntime[]; pressure: { level: "idle" | "busy" | "critical"; summary: string } };
type LocalRuntimeDecision = { allowed: boolean; requiresConfirmation: boolean; blockers: string[]; warnings: string[]; summary: string };

const workshopTabs = [
  { id: "secretary", label: "Секретарь", icon: BookOpen, appIds: [] },
  { id: "goals", label: "Задачи", icon: ListTodo, appIds: [] },
  { id: "research", label: "Исследования", icon: Search, appIds: [] },
  { id: "tools", label: "Инструменты", icon: Wrench, appIds: ["living-canvas", "boojum", "brandeshmyg", "h3", "yue2", "stable_diffusion", "beamish", "cozyclay", "snarksculpt"] },
  { id: "agents", label: "Агенты", icon: Brain, appIds: ["tove", "factory", "buzha", "persona"] },
  { id: "libraries", label: "Библиотеки", icon: Library, appIds: [] },
  { id: "manifestation", label: "Проявление", icon: Rss, appIds: [] },
  { id: "studio", label: "Студия", icon: Sparkles, appIds: ["dance2music"] },
  { id: "projects", label: "Проекты", icon: FolderOpen, appIds: [] },
  { id: "system", label: "Система", icon: Settings, appIds: ["snarkroute"] }
];

const previewMode = import.meta.env.VITE_WORKSHOP_PREVIEW === "1";
/** The Workshop opens with the tasks; an old link to «Сегодня» leads there too. */
function sectionFromUrl(): string {
  const section = location.hash.slice(1).split(/[?&]/, 1)[0];
  if (section === "bridge-panel") return "secretary";
  if (workshopTabs.some(tab => tab.id === section)) return section;
  return "goals";
}
function useWorkshopScroll(section: string, item?: string) {
  const positions = useRef<Record<string, number>>({});
  useEffect(() => {
    const key = "snarkroute.workshop.scroll";
    try { positions.current = JSON.parse(sessionStorage.getItem(key) || "{}") ?? {}; } catch { /* private browsing */ }
    const previousRestoration = history.scrollRestoration;
    history.scrollRestoration = "manual";
    const save = () => {
      try { sessionStorage.setItem(key, JSON.stringify(positions.current)); } catch { /* private browsing */ }
    };
    window.addEventListener("pagehide", save);
    return () => { window.removeEventListener("pagehide", save); save(); history.scrollRestoration = previousRestoration; };
  }, []);
  useEffect(() => {
    const saved = positions.current[section], target = !item && location.hash !== "#bridge-panel" ? (typeof saved === "number" && Number.isFinite(saved) ? saved : 0) : undefined;
    // After a reload the section is still short; the place is reached when its data arrive, unless the person scrolls first.
    let restoring = target !== undefined, frame = 0;
    const until = performance.now() + 4000;
    const settle = () => {
      if (!restoring) return;
      window.scrollTo(0, target!);
      if (Math.abs(window.scrollY - target!) <= 1 || performance.now() > until) restoring = false; else frame = window.requestAnimationFrame(settle);
    };
    frame = window.requestAnimationFrame(settle);
    const read = () => { if (!restoring) positions.current[section] = Math.max(0, window.scrollY); };
    const taken = () => { restoring = false; };
    window.addEventListener("scroll", read, { passive: true });
    for (const name of ["wheel", "touchstart", "keydown", "pointerdown"]) window.addEventListener(name, taken, { passive: true });
    return () => { window.cancelAnimationFrame(frame); window.removeEventListener("scroll", read); for (const name of ["wheel", "touchstart", "keydown", "pointerdown"]) window.removeEventListener(name, taken); };
  }, [section, item]);
}
function taskLink(id: string) { return "/agent-ops?task=" + encodeURIComponent(id); }

const PENDING_DRAFT = "snarkroute.workshop.pending-draft";
/** A text written in the palette of a separate page; read once by the main window of the same browser tab. */
function takePendingDraft() {
  try { const saved = JSON.parse(sessionStorage.getItem(PENDING_DRAFT) ?? "null"); sessionStorage.removeItem(PENDING_DRAFT); return saved && typeof saved.text === "string" ? saved as ProjectLink & { text?: string; runWhen?: "computer_free" } : undefined; } catch { return undefined; }
}
/** The same palette on the pages that have their own address. Nothing is read before it is opened. */
function CommandOnPage() {
  const [open, setOpen] = useState(false), [error, setError] = useState("");
  const { hasToken, revision } = useOwnerSession();
  const read = <T,>(path: string, owner = false) => (signal: AbortSignal) => workshopRequest<T>(apiBase, path, { signal }, owner);
  const apps = useWorkshopResource(apiBase + "/api/system/apps", read<{ apps: AppCard[] }>("/api/system/apps"), { enabled: open, interval: Infinity }).value?.apps ?? [];
  const tools = useWorkshopResource(apiBase + "/api/agent-ops/catalog@" + revision, read<{ entries: CatalogEntry[] }>("/api/agent-ops/catalog"), { enabled: open, interval: Infinity }).value?.entries;
  const projects = useWorkshopResource(apiBase + "/api/libraries/projects@" + revision, read<{ projects: WorkshopProject[] }>("/api/libraries/projects", true), { enabled: open && hasToken, interval: Infinity }).value?.projects;
  const go = (section: string, id?: string, query?: string) => {
    if (section === "tasks" && id) { location.href = taskLink(id); return; }
    const parameters = new URLSearchParams(); if (id) parameters.set("id", id); if (query) parameters.set("q", query);
    location.href = "/#" + (section === "tasks" ? "goals" : section) + (parameters.size ? "?" + parameters.toString() : "");
  };
  const launch = async (id: string) => {
    const app = apps.find(item => item.id === id); if (!app) return;
    if (previewMode) { setError("Запуск приложений недоступен в тестовой Мастерской."); return; }
    if (app.external) { window.open(app.url, `snarkroute-${app.id}`, "noopener"); return; }
    const popup = app.desktop ? null : window.open("about:blank", `snarkroute-${app.id}`);
    try { const result = await api<{ url: string }>(`/api/system/apps/${encodeURIComponent(app.id)}/open`, { method: "POST" }); if (popup) popup.location.href = result.url; else if (!app.desktop) location.href = result.url; }
    catch (reason) { popup?.close(); setError(message(reason)); }
  };
  return <>{error ? <div className="errorBanner" role="alert">{error} <button type="button" onClick={() => setError("")}>Понятно</button></div> : null}
    <WorkshopCommand apiBase={apiBase} open={open} onOpenChange={setOpen} apps={apps} projects={hasToken ? projects : undefined} tools={tools} onNavigate={go} onOpenApp={id => void launch(id)}
      onDraftTask={(text, project, runWhen) => { try { sessionStorage.setItem(PENDING_DRAFT, JSON.stringify({ text, ...(project ? projectPreset(project) : {}), ...(runWhen ? { runWhen } : {}) })); } catch { setError("Браузер не сохранил текст поручения."); return; } go("today"); }} /></>;
}

function App() {
  const [loginError, setLoginError] = useState("");
  useEffect(() => { void redeemOwnerCode(apiBase).catch(reason => setLoginError(message(reason))); }, []);
  const page = (content: React.ReactElement) => <>{content}<CommandOnPage /></>;
  if (location.pathname === "/dk-neuro") return page(<DkNeuroLivePage apiBase={apiBase} />);
  if (location.pathname === "/image-lab") return page(<ImageLabPage apiBase={apiBase} />);
  if (location.pathname === "/snarksculpt" || location.pathname.startsWith("/snarksculpt/")) return page(<SnarkSculptPage apiBase={apiBase} />);
  if (location.pathname.startsWith("/logs")) return page(<TerminalPage apiBase={apiBase} />);
  if (location.pathname === "/unreal") return page(<UnrealPage apiBase={apiBase} />);
  if (location.pathname === "/snarkbrowser") return page(<SnarkBrowserPage apiBase={apiBase} />);
  if (location.pathname === "/desktop-memory" || (location.pathname.startsWith("/agent-ops") && location.hash === "#desktop-memory")) return page(<DesktopMemoryPage apiBase={apiBase} />);
  if (location.pathname.startsWith("/agent-ops")) return page(<AgentOpsPage apiBase={apiBase} />);
  if (location.pathname.startsWith("/buzha")) return page(<BuzhaPage apiBase={apiBase} />);
  if (location.pathname.startsWith("/white-rabbit")) return page(<WhiteRabbitPage apiBase={apiBase} />);
  if (location.pathname === "/freehand" || location.pathname.startsWith("/freehand/")) return page(<FreehandPage apiBase={apiBase} />);
  if (location.pathname === "/forma" || location.pathname.startsWith("/forma/")) return page(<FormaPage apiBase={apiBase} />);
  if (location.pathname === "/unlimited-svg" || location.pathname.startsWith("/unlimited-svg/")) return page(<UnlimitedSVGPage apiBase={apiBase} />);
  if (location.pathname === "/designos" || location.pathname.startsWith("/designos/")) return page(<DesignosPage apiBase={apiBase} />);
  if (location.pathname === "/wvy" || location.pathname.startsWith("/wvy/")) return page(<WvyPage apiBase={apiBase} />);
  if (location.pathname === "/anymove" || location.pathname.startsWith("/anymove/")) return page(<AnymovePage apiBase={apiBase} />);
  if (location.pathname === "/ember" || location.pathname.startsWith("/ember/")) return page(<EmberWorkshopPage apiBase={apiBase} />);
  if (location.pathname === "/gemini" || location.pathname.startsWith("/gemini/")) return page(<GeminiWorkshopPage apiBase={apiBase} />);
  return location.pathname.startsWith("/persona") ? page(<PersonaAgent />) : <Launcher loginError={loginError} />;
}

function Launcher({ loginError }: { loginError: string }) {
  const [activeTab, setActiveTab] = useState(() => sectionFromUrl());
  const readSelection = () => new URLSearchParams(location.hash.split("?")[1] ?? "");
  const [selection, setSelection] = useState(readSelection);
  const [commandOpen, setCommandOpen] = useState(false);
  const [preset, setPreset] = useState<ProjectLink & { text?: string; runWhen?: "computer_free" } | undefined>(takePendingDraft);
  useWorkshopScroll(activeTab, selection.get("id") ?? undefined);
  const page = useRef<HTMLElement>(null);
  useRememberedDetails(page);
  const [visited, setVisited] = useState(() => new Set([activeTab]));
  const [diagnostics, setDiagnostics] = useRemembered("board", true);
  const [localLoginError, setLocalLoginError] = useState("");
  const { hasToken, revision } = useOwnerSession();
  const { status, data: statusData } = useAgentOpsStatus(apiBase);
  const owner = hasToken && status?.identity?.kind === "owner";
  const signIn = ownerPrompt(hasToken, statusData.state);
  const appsData = useWorkshopResource(apiBase + "/api/system/apps", signal => readWorkshopJson<{ apps: AppCard[] }>(apiBase + "/api/system/apps", { signal }),
    { interval: 60_000, changeEvent: "snarkroute:apps-changed", empty: data => data.apps.length === 0 });
  const apps = appsData.value?.apps ?? [];
  const projectPath = "/api/libraries/projects";
  const catalogPath = "/api/agent-ops/catalog";
  const projects = useWorkshopResource(apiBase + projectPath + "@" + revision,
    signal => workshopRequest<{ projects: WorkshopProject[] }>(apiBase, projectPath, { signal }, true),
    { enabled: owner && (activeTab === "projects" || commandOpen), interval: 120_000, empty: data => !data.projects.length });
  const catalog = useWorkshopResource(apiBase + catalogPath + "@" + revision,
    signal => workshopRequest<{ entries: CatalogEntry[] }>(apiBase, catalogPath, { signal }),
    { enabled: activeTab === "tools" || commandOpen, interval: 120_000, empty: data => !data.entries.length });
  const readRequest = useCallback(<T,>(path: string, init?: RequestInit) => workshopRequest<T>(apiBase, path, init), []);
  const ownerRequest = useCallback(<T,>(path: string, init?: RequestInit) => workshopRequest<T>(apiBase, path, init, true), []);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const secretaryInbox = useSecretaryInbox(apiBase, owner);
  const bridgeInbox = useBridgeInbox(apiBase, owner);
  const agentInbox = useOwnerQuestionsInbox(apiBase, owner);
  const attention = useAttention({ agents: agentInbox, sheet: secretaryInbox, bridge: bridgeInbox });
  function refreshAttention() {
    agentInbox.refresh();
    secretaryInbox.refresh();
    bridgeInbox.refresh();
  }
  const boojum = apps.find(app => app.id === "boojum");
  const livingCanvas = apps.find(app => app.id === "living-canvas");
  async function refresh() { appsData.refresh(); }

  function navigate(section: string, id?: string, query?: string) {
    if (section === "tasks" && id) { location.href = taskLink(id); return; }
    const target = section === "tasks" ? "goals" : section;
    const parameters = new URLSearchParams();
    if (id) parameters.set("id", id);
    if (query) parameters.set("q", query);
    const address = "#" + target + (parameters.size ? "?" + parameters.toString() : "");
    if (location.hash !== address) history.pushState(null, "", address);
    setSelection(parameters);
    setActiveTab(target);
  }

  useEffect(() => {
    document.title = "Мастерская";
    const link = ensureFavicon();
    link.type = "image/png";
    link.href = "/launcher-icon.png";
    const changed = () => { setActiveTab(sectionFromUrl()); setSelection(readSelection()); };
    window.addEventListener("popstate", changed);
    window.addEventListener("hashchange", changed);
    return () => {
      window.removeEventListener("popstate", changed);
      window.removeEventListener("hashchange", changed);
    };
  }, []);
  useEffect(() => {
    setVisited(previous => previous.has(activeTab) ? previous : new Set([...previous, activeTab]));
  }, [activeTab]);
  useEffect(() => {
    if (owner) setLocalLoginError("");
  }, [owner]);

  async function login() {
    setLocalLoginError("");
    try { await requestOwnerLogin(); }
    catch (reason) { setLocalLoginError(message(reason)); }
  }

  async function openApp(app: AppCard, section?: "/tech-radar") {
    if (previewMode) { setError("Запуск приложений недоступен в тестовой Мастерской."); return; }
    // A page outside this computer (Секретарь on claude.ai): just open it, nothing to start.
    if (app.external) { window.open(app.url, `snarkroute-${app.id}`, "noopener"); return; }
    const cardId = section ? "tech-radar" : app.id;
    // A desktop program (YuE2 Studio) opens its own window: no browser tab.
    if (app.desktop && !section) {
      setBusy(cardId); setError("");
      try { await api(`/api/system/apps/${encodeURIComponent(app.id)}/open`, { method: "POST" }); await refresh(); }
      catch (reason) { setError(message(reason)); } finally { setBusy(""); }
      return;
    }
    setBusy(cardId); setError("");
    const popup = window.open("about:blank", `snarkroute-${cardId}`);
    try {
      const result = await api<{ url: string; started: boolean }>(`/api/system/apps/${encodeURIComponent(app.id)}/open`, { method: "POST" });
      const url = section ? new URL(section, result.url).href : result.url;
      if (popup) popup.location.href = url; else location.href = url;
      window.setTimeout(() => void refresh(), 1400);
    } catch (reason) {
      popup?.close(); setError(message(reason));
      if (app.id === "cozyclay" || app.id === "stable_diffusion") showTerminal(app.id);
    } finally { setBusy(""); }
  }


  return <main className="launcherPage workshopHome" ref={page}>
    <header className="workshopHeader">
      <div className="workshopMasthead">
        <div className="launcherBrand"><img src="/launcher-icon.png" alt="" /><h1>Локальная мастерская</h1></div>
        <div className="workshopServer" style={{flexWrap:"wrap"}}>
          {previewMode ? <div className="workshopPreviewFlag">Тестовый контур</div> : null}
          <div className="runtimePill"><i className="workshopStatusDot" data-state={statusData.state} />{statusData.state === "ready" ? "SnarkRoute работает" : statusData.state === "stale" ? "Связь прервана" : statusData.state === "unavailable" ? "SnarkRoute недоступен"
            : statusData.state === "unauthorized" || statusData.state === "forbidden" ? "Нет доступа"
            : statusData.state === "error" ? "Состояние неизвестно" : statusData.state === "loading" && statusData.detail ? "Диспетчер загружается" : "Проверяю связь"}</div>
          <button className="secretaryButton" type="button" aria-label="Командная палитра" title="Ctrl+K" onClick={() => setCommandOpen(true)}><Search size={16} /></button>
          <button className="secretaryButton" type="button" aria-label={diagnostics ? "Свернуть табло" : "Развернуть табло"} title={diagnostics ? "Свернуть табло в одну строку" : "Развернуть табло"} aria-controls="workshop-diagnostics" aria-expanded={diagnostics} onClick={() => setDiagnostics(value => !value)}><ChevronDown size={16} style={{transform: diagnostics ? "rotate(180deg)" : undefined}} /></button>
          {!previewMode ? <RestartSnarkRoute starting={statusData.state === "loading" && Boolean(statusData.detail)} apiPort={Number(new URL(apiBase).port || 80)} onHealthy={() => statusData.refresh()} /> : null}
        </div>
      </div>
      {loginError || localLoginError ? <p className="errorBanner" role="alert">{localLoginError || loginError}</p> : null}
      <WorkshopDataNotice data={statusData} />
      <WorkshopPanelActivity.Provider value>
        <div id="workshop-diagnostics">
          {/* Folded, the board is one line with the same readings, mode, limits, terminals, parking and stop. */}
          <div className={`workshopConsole${diagnostics ? "" : " compact"}`}><ComputerResources apiBase={apiBase} compact={!diagnostics} /><div className="heroRuntimes"><AgentOpsStatusBar apiBase={apiBase} showResources={false} ownerQuestions={owner ? attention.count || undefined : undefined} /><LocalRuntimeControl compact={!diagnostics} /></div></div>
          {diagnostics ? <WorkshopVersions apiBase={apiBase} /> : null}
        </div>
      </WorkshopPanelActivity.Provider>
    </header>
    <TerminalPanel apiBase={apiBase} />
    <WorkshopCommand apiBase={apiBase} open={commandOpen} onOpenChange={setCommandOpen} apps={apps} projects={owner ? projects.value?.projects : undefined}
      tools={catalog.value?.entries} tasks={owner ? status?.tasks : undefined} onNavigate={navigate}
      onDraftTask={(text, project, runWhen) => { setPreset({ text, ...(project ? projectPreset(project) : {}), ...(runWhen ? { runWhen } : {}) }); navigate("goals"); }}
      onOpenApp={id => { const app = apps.find(item => item.id === id); if (app) void openApp(app); }} />
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    <div>
    <div id="workshop-navigation" className="workshopTabs" role="tablist" aria-orientation="horizontal" aria-label="Разделы мастерской">
      {workshopTabs.map((tab, index) => <button type="button" key={tab.id} id={`workshop-tab-${tab.id}`}
        role="tab" aria-selected={activeTab === tab.id} aria-controls={`workshop-panel-${tab.id}`}
        title={tab.label} aria-label={tab.label}
        tabIndex={activeTab === tab.id ? 0 : -1} onClick={() => navigate(tab.id)}
        onKeyDown={event => {
          const nextIndex = ["ArrowRight", "ArrowDown"].includes(event.key) ? (index + 1) % workshopTabs.length
            : ["ArrowLeft", "ArrowUp"].includes(event.key) ? (index + workshopTabs.length - 1) % workshopTabs.length
            : event.key === "Home" ? 0 : event.key === "End" ? workshopTabs.length - 1 : undefined;
          if (nextIndex === undefined) return;
          event.preventDefault();
          navigate(workshopTabs[nextIndex].id);
          document.getElementById(`workshop-tab-${workshopTabs[nextIndex].id}`)?.focus();
        }}><span className="workshopTabText">{tab.label}</span>{/* Nothing without questions; a grey dash only when some are known and a source is silent. */}{tab.id === "secretary" && owner ? attention.count ? <span className="secretaryTabCount">{attention.count}</span> : attention.count == null && attention.rows?.length ? <span className="secretaryTabCount empty">—</span> : null : null}</button>)}
    </div>
    <div className="workshopPane">
    {workshopTabs.filter(tab => visited.has(tab.id) || tab.id === activeTab).map(tab => <WorkshopPanelActivity.Provider key={tab.id} value={activeTab === tab.id}>
      <section className="appGrid workshopPanel" id={`workshop-panel-${tab.id}`} role="tabpanel" aria-labelledby={`workshop-tab-${tab.id}`} hidden={activeTab !== tab.id}>
      {tab.id === "projects" ? <WorkshopProjects apiBase={apiBase} data={owner ? { ...projects, value: projects.value?.projects } : { state: "unauthorized" }}
        selectedId={activeTab === "projects" ? selection.get("id") ?? undefined : undefined} onSelect={id => navigate("projects", id)}
        onRefresh={projects.refresh} request={ownerRequest} canEdit={owner} active={activeTab === "projects"} tasks={owner ? status?.tasks : undefined}
        onOpenTask={id => { location.href = taskLink(id); }}
        onOpenApp={id => { const app = apps.find(item => item.id === id); if (app) void openApp(app); }}
        onDraftTask={project => { setPreset(projectPreset(project)); navigate("goals"); }}
        onOpenBoojum={boojum && !previewMode ? (project, file) => openBoojumRoute(ownerRequest, projectPreset(project), file, boojum.url) : undefined}
        onOpenCanvas={livingCanvas ? () => void openApp(livingCanvas) : undefined} /> : null}
      {tab.id === "secretary" && owner ? <><AttentionBoard apiBase={apiBase} view={attention}
        id={activeTab === "secretary" ? selection.get("id") ?? undefined : undefined} select={id => navigate("secretary", id)}
        taskLink={taskLink} refresh={refreshAttention} /><SmsGatewayPanel apiBase={apiBase} /><OwnerMailPanel apiBase={apiBase} /></> : null}
      {tab.id === "secretary" && !owner ? <div className="workshopDeskCard"><h2>Секретарь</h2><p>{signIn ?? "Войдите как владелец, чтобы увидеть вопросы."}</p></div> : null}
      {tab.id === "goals" ? <NewOrder apiBase={apiBase} data={statusData} owner={owner} taskLink={taskLink} preset={preset} /> : null}
      {tab.id === "goals" && owner ? <GoalsPanel apiBase={apiBase} secretaryPending={attention.count} attentionRows={attention.rows} onOpenSecretary={() => navigate("secretary")} /> : null}
      {tab.id === "goals" && owner ? <LatestResults apiBase={apiBase} data={statusData} taskLink={taskLink} /> : null}
      {tab.id === "goals" && !owner ? <div className="workshopDeskCard"><h2>Задачи</h2><p>{signIn ?? "Войдите как владелец, чтобы увидеть поручения."}</p></div> : null}
      {tab.id === "tools" ? <WorkshopToolsCatalog data={{ ...catalog, value: catalog.value?.entries }}
        selectedId={activeTab === "tools" ? selection.get("id") ?? undefined : undefined}
        onSelect={id => navigate("tools", id, selection.get("q") ?? undefined)} request={readRequest} onRefresh={catalog.refresh}
        active={activeTab === "tools"} search={activeTab === "tools" ? selection.get("q") ?? undefined : undefined} /> : null}
      {tab.id === "studio" ? <>
        {[
          ["Этюд", "10–30 секунд: пластика, силуэт, эксперимент", "Создай короткий художественный этюд. Сначала проверь движение и силуэт, затем материалы и свет. Используй Three.js для процедурной графики, если подходит."],
          ["Раскадровка", "Ключевые кадры и аниматик", "Подготовь раскадровку, ключевые позы, композицию и черновой аниматик."],
          ["Производство", "Законченное произведение", "Выбери технологию под художественную задачу, создай произведение, проверь отрендеренные кадры и исправь дефекты."],
          ["Доработка", "Точечные художественные правки", "Сохрани исходную версию. Измени только запрошенное, сравни результат с исходником."],
          ["Пространство", "Интерактивные трёхмерные миры", "Создай интерактивное пространство. Проверь геометрию, свет, звук и навигацию. Рассмотри Three.js/WebGPU."]
        ].map(([title, description, instruction]) => <div className="appCard" key={title}>
          <button className="cardMain" onClick={() => { setPreset({ text: "Творческий режим: " + title + "\n" + instruction + "\nЗадача: " }); navigate("goals"); }}>
            <span className="appIcon"><Sparkles /></span><span className="appCopy"><strong>{title}</strong><small>{description}</small></span><span className="cardFooter">Создать задачу <ArrowUpRight /></span>
          </button>
        </div>)}
      </> : null}
      {tab.id === "libraries" ? <OwnerLibraries apiBase={apiBase} active={activeTab === "libraries"} /> : null}
      {tab.id === "manifestation" ? <Manifestation apiBase={apiBase} active={activeTab === "manifestation"} /> : null}
      {tab.id === "tools" ? <GeminiWorkshopTile /> : null}
      {tab.id === "tools" ? <EmberWorkshopTile /> : null}
      {tab.id === "tools" ? <FreehandCard /> : null}
      {tab.id === "system" ? <DkNeuroCard apiBase={apiBase} /> : null}
      {tab.id === "tools" ? <ImageLabCard /> : null}
      {tab.id === "tools" ? <PatchyCard apiBase={apiBase} /> : null}
      {tab.id === "tools" ? <FormaCard /> : null}
      {tab.id === "tools" ? <WvyCard apiBase={apiBase} /> : null}
      {tab.id === "tools" ? <AnymoveCard apiBase={apiBase} /> : null}
      {tab.id === "tools" ? <UnrealCard /> : null}
      {tab.id === "tools" ? <DesignosCard /> : null}
      {tab.id === "tools" ? <UnlimitedSVGCard apiBase={apiBase} /> : null}
      {tab.id === "system" ? <PultCard apiBase={apiBase} /> : null}
      {tab.id === "system" ? <BackupCard apiBase={apiBase} /> : null}
      {tab.id === "system" ? <DesktopMemoryCard apiBase={apiBase} /> : null}
      {tab.id === "system" ? <AgentOpsCard apiBase={apiBase} /> : null}
      {tab.id === "research" && livingCanvas ? <TechRadarCard apiBase={apiBase} running={livingCanvas.running} busy={busy === "tech-radar"} index={0} onOpen={() => void openApp(livingCanvas, "/tech-radar")} /> : null}
      {tab.id === "research" ? <WhiteRabbitCard /> : null}
      {(tab.id === "research" && !livingCanvas) || (tab.id === "agents" && !apps.length) ? <WorkshopDataNotice data={appsData} /> : null}
      {tab.appIds.flatMap(id => apps.filter(app => app.id === id)).map((app, appIndex) => {
        const index = appIndex;
        if (app.controllable) return <AutonomousAppCard key={app.id} app={app.id === "buzha" ? { ...app, description: "Поручения, постоянная память, инструменты и Приёмщик" } : app} apiBase={apiBase} index={index} openPath={app.id === "buzha" ? "/buzha" : undefined} />;
        return <div key={app.id} className={`appCard ${app.accent}`} style={{ animationDelay: `${index * 55}ms` }}>
          <button className="cardMain" onClick={() => void openApp(app)} disabled={app.id === "stable_diffusion" && busy === app.id}>
          <span className="cardGlow" /><AppIcon icon={app.icon} />
          <span className="appCopy"><strong>{app.name}</strong><small>{app.description}</small></span>
          <span className="cardFooter">{app.external && typeof app.pending === "number"
            ? <span className={app.pending > 0 ? "status ask" : "status on"} title={app.error ? `Не удалось обновить: ${app.error}` : undefined}>{app.pending > 0 ? <span className="askCount">{app.pending}</span> : <CheckCircle2 />}{app.pending > 0 ? `${pendingWord(app.pending)} ответа` : "всё отвечено"}</span>
            : <span className={app.running ? "status on" : "status"}>{app.running ? <CheckCircle2 /> : <Circle />}{app.id === "cozyclay" ? (app.status === "error" || app.status === "occupied" ? "ошибка" : app.status === "unavailable" ? "нет установки" : app.status === "starting" ? "запускается" : app.running ? "работает" : "готово") : app.id === "stable_diffusion" ? (app.status === "starting" ? "запускается" : app.status === "error" ? "ошибка" : app.running ? "работает" : "готово") : app.id === "yue2" ? yueStatus(app) : app.external ? "claude.ai" : app.running ? "открыто" : "готово"}</span>}{busy === app.id ? <LoaderCircle className="spin" /> : <ArrowUpRight />}</span>
          </button>
          {app.id === "stable_diffusion" ? <span className="cardActions"><button title="Показать терминал Stable Diffusion" onClick={() => showTerminal(app.id)}><SquareTerminal /> Терминал</button></span> : null}
          
        </div>;
      })}
      {tab.id === "studio" ? <div className="workshopDeskCard"><h2>Творческие инструменты</h2><p>Three.js / WebGPU · Blender / Cycles · Python / NumPy · FFmpeg · TouchDesigner · Unreal Engine</p><p>Оригинальные навыки Astra: импорт ожидается.</p></div> : null}
      {tab.id === "tools" ? <ProjectPublisherCard /> : null}
      {tab.id === "system" ? <ModelCatalogCard apiBase={apiBase} index={tab.appIds.length} /> : null}
      {tab.id === "system" ? <SnarkBridgeCard apiBase={apiBase} /> : null}
      {tab.id === "system" ? <SnarkBrowserCard apiBase={apiBase} /> : null}
      {tab.id === "system" && owner ? <ProviderMoneyCard apiBase={apiBase} /> : null}
      {tab.id === "system" ? <ProviderKeysCard apiBase={apiBase} owner={owner} /> : null}
      {tab.id === "system" ? <ComputerProfiles preselect={activeTab === "system" && selection.get("id")?.startsWith("profile-") ? selection.get("id")!.slice(8) : undefined} apiBase={apiBase} owner={owner} resources={statusData.state === "ready" ? status?.resources ?? null : null} /> : null}
      {tab.id === "system" ? <WorkshopPerformance apiBase={apiBase} owner={owner} /> : null}
    </section></WorkshopPanelActivity.Provider>)}
    </div></div>
  </main>;
}

/** "1 вопрос ждёт", "3 вопроса ждут", "5 вопросов ждут" — the number itself is drawn as a badge. */
function pendingWord(count: number) {
  const mod10 = count % 10, mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return "вопрос ждёт";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "вопроса ждут";
  return "вопросов ждут";
}

function yueStatus(app: AppCard) {
  return ({ unavailable: "нет установки", stopped: "готово", starting: "запускается", ready: "открыто", error: "ошибка" } as Record<string, string>)[app.status ?? "stopped"] ?? app.status;
}

function LocalRuntimeControl({ compact = false }: { compact?: boolean }) {
  const [action, setAction] = useState("");
  const [localError, setLocalError] = useState("");
  const { alerts } = useServiceLogs(apiBase);
  const terminalMenu = useTerminalContextMenu();
  const { status: agentOps, data: dispatch } = useAgentOpsStatus(apiBase);
  const [cozyClayBusy, setCozyClayBusy] = useState(false);
  const [cozyClayError, setCozyClayError] = useState("");
  const cozy = useDeckReading<CozyClayControl>(apiBase, "/api/system/apps/cozyclay/status", cozyClayBusy,
    value => value.status === "starting");
  const cozyClay = cozy.value;
  const hosts = useDeckReading<LocalRuntimeSnapshot>(apiBase, "/api/system/local-runtimes", Boolean(action),
    value => value.runtimes.some(item => item.busy || ["busy", "starting", "loading"].includes(item.state)));
  const snapshot = hosts.value;
  const parking = useDeckReading<{ parked: boolean; runtimes: string[]; tasks: string[] }>(apiBase, "/api/system/park", Boolean(action));
  const parkState = parking.value;
  const hasUpscale = snapshot?.runtimes.some(item => item.id === "upscale") ?? false;
  const catalogPath = "/api/models/for-node/local_video_upscale";
  const catalogData = useWorkshopResource(apiBase + catalogPath, async signal => {
    const result = await workshopRequest<{ modelCount?: number; models?: Array<{ availability?: { status?: string } }> }>(
      apiBase, catalogPath, { signal }, false, 15_000);
    if (!Array.isArray(result.models)) throw new Error("Нет сведений о моделях");
    return { total: result.modelCount ?? result.models.length,
      available: result.models.filter(model => model.availability?.status === "available").length };
  }, { enabled: hasUpscale, interval: 120_000, changeEvent: "snarkroute:apps-changed" });
  const unavailable = [!hosts.ready && hosts.error && "службы", !parking.ready && parking.error && "парковка",
    !cozy.ready && cozy.error && "CozyClay", hasUpscale && catalogData.detail && "модели"].filter(Boolean);
  const warning = localError || cozyClayError || (unavailable.length ? "Нет свежих данных · " + unavailable.join(", ") : "");
  const activeTasks = dispatch.state === "ready" && Boolean(agentOps?.queue.active);
  const canStopRuntime = hosts.ready && snapshot?.runtimes.some(runtime => runtime.control.canStop);

  async function changeCozyClay() {
    if (!cozyClay || !cozy.ready) return;
    const stop = cozyClay.running;
    if (stop && !cozyClay.managed && !window.confirm(
      "CozyClay запущен вручную. Сохрани сцену перед остановкой: процесс будет завершён, несохранённые изменения могут пропасть. Остановить?"
    )) return;
    setCozyClayBusy(true); setCozyClayError("");
    try {
      await api(stop ? "/api/system/apps/cozyclay/stop" : "/api/system/apps/cozyclay/open", {
        method: "POST",
        ...(stop && !cozyClay.managed
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmExternalStop: true }) }
          : {})
      });
      window.dispatchEvent(new Event("snarkroute:apps-changed"));
    } catch (reason) {
      setCozyClayError(message(reason));
      showTerminal("cozyclay");
    } finally { setCozyClayBusy(false); }
  }

  async function togglePark() {
    if (action || !parking.ready) return;
    const unpark = Boolean(parkState?.parked);
    setAction(unpark ? "all:unpark" : "all:park"); setLocalError("");
    try {
      const result = await api<{ results: Array<{ id: string; ok: boolean; error?: string }>; tasks?: Array<{ id: string; ok: boolean; error?: string }> }>(unpark ? "/api/system/unpark" : "/api/system/park", { method: "POST" });
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
      const failures = [...result.results, ...(result.tasks ?? [])].filter(item => !item.ok);
      if (failures.length) setLocalError(failures.map(item => `${item.id}: ${item.error}`).join(" · "));
      window.dispatchEvent(new Event("snarkroute:apps-changed"));
    } catch (reason) { setLocalError(message(reason)); }
    finally { setAction(""); }
  }

  async function change(runtime: LocalRuntime, nextAction: "start" | "stop") {
    setAction(`${runtime.id}:${nextAction}`); setLocalError("");
    try {
      if (nextAction === "start") {
        const preflight = await api<{ decision: LocalRuntimeDecision }>(`/api/system/local-runtimes/${runtime.id}/admission?intent=start`);
        if (!preflight.decision.allowed) throw new Error(preflight.decision.summary);
        let force = false;
        if (preflight.decision.requiresConfirmation) {
          force = window.confirm(`${preflight.decision.summary}\n\nВсё равно запустить ${runtime.label}?`);
          if (!force) return;
        }
        await api(`/api/system/local-runtimes/${runtime.id}/start`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ force }) });
      } else {
        await api(`/api/system/local-runtimes/${runtime.id}/stop`, { method: "POST", headers: jsonHeaders, body: "{}" });
      }
    } catch (reason) {
      setLocalError(message(reason));
    } finally {
      setAction("");
    }
  }

  async function stopAll() {
    if (action) return;
    setAction("all:stop"); setLocalError("");
    try {
      const result = await api<{ results: Array<{ id: string; ok: boolean; error?: string }>; tasks?: Array<{ id: string; ok: boolean; error?: string }> }>("/api/system/local-runtimes/stop-all", { method: "POST" });
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
      const failures = [...result.results, ...(result.tasks ?? [])].filter(item => !item.ok);
      if (failures.length) setLocalError(failures.map(item => `${item.id}: ${item.error}`).join(" · "));
      window.dispatchEvent(new Event("snarkroute:apps-changed"));
    } catch (reason) { setLocalError(message(reason)); }
    finally { setAction(""); }
  }

  return <div className={`runtimeDeck ${snapshot?.pressure.level ?? "idle"}`} title={localError || snapshot?.pressure.summary || "Локальные процессы"}>
    {compact ? <span className="opsMetric" title={(snapshot?.runtimes ?? []).filter(item => item.online).map(item => item.label).join(", ") || "Локальные службы не запущены"}>Службы {hosts.ready ? (snapshot?.runtimes ?? []).filter(item => item.online).length + (cozyClay?.running ? 1 : 0) : "—"}</span> : null}
    <span className="runtimeDeckItems" hidden={compact} onContextMenu={terminalMenu.onContextMenu}>
      <span className={`runtimeMini ${!cozy.ready ? "stale" : cozyClay?.status === "starting" ? "starting" : cozyClay?.running ? "ready" : cozyClay?.status === "error" || cozyClay?.status === "occupied" ? "error" : "stopped"}`}
        data-service-id="cozyclay" data-service-label="CozyClay" data-log-alert={alerts.has("cozyclay") || undefined}
        title={`${cozyClayError || cozy.error || cozyClay?.error || (!cozy.ready ? "Проверяю CozyClay" : cozyClay?.running ? "CozyClay работает" : "CozyClay не запущен")} · правый клик: терминал`}>
        <span className="runtimeMiniDot" />
        <span>CozyClay</span>
        <button type="button" onClick={() => void changeCozyClay()}
          disabled={!cozyClay || !cozy.ready || (!cozyClay.running && !["stopped", "error"].includes(cozyClay.status))}
          aria-label={cozyClay?.running ? "Остановить CozyClay" : "Запустить CozyClay"}
          title={cozyClay?.running && !cozyClay.managed ? "Ручной запуск: остановить после подтверждения и сохранения сцены"
            : cozyClay?.running ? "Остановить CozyClay" : "Запустить CozyClay"}>
          {cozyClayBusy ? <LoaderCircle className="spin" /> : cozyClay?.running ? <Square /> : <Play />}
        </button>
      </span>
      <ProjectPublisherControl logAlert={alerts.has("publisher")} />
      <BeamishControl apiBase={apiBase} logAlert={alerts.has("beamish")} />
      {(snapshot?.runtimes ?? []).map((runtime) => {
        const working = action === "all:stop" || action.startsWith(`${runtime.id}:`);
        const catalog = runtime.id === "upscale" && catalogData.state === "ready" ? catalogData.value : undefined;
        const catalogText = runtime.id === "upscale" ? catalog ? `${catalog.available}/${catalog.total}` : "?" : "";
        const detail = [hosts.error && "Нет свежих данных", runtime.detail || runtime.state,
          catalog ? `${catalog.available} из ${catalog.total} моделей готовы` : catalogText && "Нет данных о моделях"].filter(Boolean).join(" · ");
        const nextAction: "start" | "stop" = runtime.control.canStop || runtime.online ? "stop" : "start";
        const canAct = hosts.ready && (nextAction === "stop" ? runtime.control.canStop : runtime.control.canStart);
        const actionLabel = nextAction === "stop" ? "Остановить" : "Запустить";
        return <span className={`runtimeMini ${hosts.ready ? runtime.state : "stale"}`} key={runtime.id} title={`${detail} · правый клик: терминал`} data-service-id={runtime.id} data-service-label={runtime.label} data-log-alert={alerts.has(runtime.id) || undefined}>
          <span className="runtimeMiniDot" />
          <span>{runtime.label}{runtime.discovered ? " · auto" : ""}</span>
          {hosts.ready && runtime.id === "stable_diffusion" && runtime.online ? <a href={runtime.endpoint} target="_blank" rel="noreferrer" title="Открыть Stable Diffusion">Открыть</a> : null}
          {catalogText ? <span className={`runtimeMiniCatalog${catalog ? "" : " unknown"}`}>{catalogText}</span> : null}
          <button type="button" aria-label={`${actionLabel} ${runtime.label}`} title={canAct ? `${actionLabel} ${runtime.label}` : `${actionLabel} ${runtime.label} сейчас недоступно`} onClick={() => void change(runtime, nextAction)} disabled={working || !canAct}>{working ? <LoaderCircle className="spin" /> : nextAction === "stop" ? <Square /> : <Play />}</button>
        </span>;
      })}
    </span>
    <TerminalsButton apiBase={apiBase} />
    <button type="button" className={`parkButton${parkState?.parked ? " parked" : ""}`}
      aria-label={parkState?.parked ? "Вернуть всё как было" : "Припарковать: освободить ресурсы на время"}
      onClick={() => void togglePark()}
      disabled={!parking.ready || (!parkState?.parked && !canStopRuntime && !activeTasks)}
      title={parkState?.parked
        ? `Вернуть как было: поднять ${parkState.runtimes.length} сервис(ов) и возобновить ${parkState.tasks.length} задач(и), припаркованных ранее.`
        : "Припарковать: поставить задачи агентов на паузу (ничего не отменяется) и остановить свои сервисы, запомнив их. Кнопка «Вернуть» поднимет всё как было."}>
      {action.startsWith("all:park") || action === "all:unpark" ? <LoaderCircle className="spin" /> : parkState?.parked ? <RotateCcw /> : <Pause />}
    </button>
    <button type="button" className="stopAllButton" aria-label={action === "all:stop" ? "Останавливаю все задачи" : "Остановить все задачи"} onClick={() => void stopAll()} disabled={Boolean(action) || (!canStopRuntime && !activeTasks)} title="Остановить все задачи: отменить управляемые поручения агентов и остановить локальные модели через их собственные обработчики. Посторонние процессы не затрагиваются.">{action === "all:stop" ? <LoaderCircle className="spin" /> : <Square />}</button>
    {warning ? <span role="status" title={warning} className="runtimeDeckError">{warning}</span> : null}
    {terminalMenu.element}
  </div>;
}

function BonsaiRuntimeControl({ onStatusChange }: { onStatusChange?: (status: BonsaiStatus["status"]) => void }) {
  const [runtime, setRuntime] = useState<BonsaiStatus>();
  const [action, setAction] = useState<"start" | "stop" | "">("");
  const [localError, setLocalError] = useState("");
  const previousStatus = useRef<BonsaiStatus["status"]>();
  const statusCallback = useRef(onStatusChange);
  statusCallback.current = onStatusChange;

  async function refresh() {
    const next = await api<BonsaiStatus & { ok: boolean }>("/api/system/bonsai");
    setRuntime(next);
    setLocalError("");
    if (previousStatus.current && previousStatus.current !== next.status) statusCallback.current?.(next.status);
    previousStatus.current = next.status;
  }

  // Often only while the model is being started or stopped; a settled state is checked calmly.
  usePanelPolling(async signal => {
    try { await refresh(); }
    catch (reason) { if (!signal.aborted) setLocalError(message(reason)); throw reason; }
  }, action || runtime && !["ready", "stopped", "error"].includes(runtime.status) ? 2_000 : 15_000);

  async function change(nextAction: "start" | "stop") {
    setAction(nextAction); setLocalError("");
    try {
      if (nextAction === "start") {
        const next = await api<BonsaiStatus & { ok: boolean }>("/api/system/bonsai/start", { method: "POST" });
        setRuntime(next); previousStatus.current = next.status;
      } else {
        const result = await api<{ status: BonsaiStatus }>("/api/system/bonsai/stop", { method: "POST" });
        setRuntime(result.status); previousStatus.current = result.status.status; statusCallback.current?.(result.status.status);
      }
      await refresh();
    } catch (reason) {
      setLocalError(message(reason));
      await refresh().catch(() => undefined);
    } finally { setAction(""); }
  }

  const state = runtime?.status ?? "starting";
  const label = ({ stopped: "остановлен", starting: "запускается", loading: "загружается", ready: "готов", error: "ошибка" } as const)[state];
  const detail = localError || runtime?.error || `Bonsai 2 27B: ${label}`;
  return <div className={`bonsaiRuntime ${state}`} title={detail}>
    <span className="bonsaiState"><span className="bonsaiDot" /> Bonsai · {label}</span>
    <button type="button" onClick={() => void change("start")} disabled={Boolean(action) || state !== "stopped"} title="Запустить Bonsai 2 27B">{action === "start" ? <LoaderCircle className="spin" /> : <Play />}<span>Запустить</span></button>
    <button type="button" onClick={() => void change("stop")} disabled={Boolean(action) || !["starting", "loading", "ready"].includes(state)} title="Остановить Bonsai и освободить видеокарту">{action === "stop" ? <LoaderCircle className="spin" /> : <Square />}<span>Остановить</span></button>
  </div>;
}

function PersonaAgent() {
  const initialModelPreferences = useRef(parsePersonaModelPreferences(window.localStorage.getItem("jabberwock:model-preferences"))).current;
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activeId, setActiveId] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, setModelId] = useState(initialModelPreferences.manualModelId);
  const [routeKey, setRouteKey] = useState(initialModelPreferences.manualRouteKey);
  const [autoMode, setAutoMode] = useState(initialModelPreferences.autoMode);
  const [autoStrategy, setAutoStrategy] = useState<AutoStrategy>(initialModelPreferences.autoStrategy);
  const [autoTrace, setAutoTrace] = useState<AutoTrace | undefined>();
  const [projects, setProjects] = useState<Project[]>([]);
  const [workspace, setWorkspace] = useState("");
  const [objective, setObjective] = useState("");
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const conversation = useRef<HTMLElement>(null);
  const [allowWrite, setAllowWrite] = useState(true);
  const [allowShell, setAllowShell] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [codexRetry, setCodexRetry] = useState<CodexHandoffRetry>();
  const [activity, setActivity] = useState<ProgressEvent[]>([]);
  const [activityTaskId, setActivityTaskId] = useState("");
  const [jobId, setJobId] = useState("");
  const [jobStatus, setJobStatus] = useState<RunJob["status"] | "">("");
  const [stopping, setStopping] = useState(false);
  const monitoringJob = useRef("");
  const active = tasks.find((task) => task.task_id === activeId);
  const model = models.find((item) => item.id === modelId);
  const routes = useMemo(() => (model?.providerRoutes ?? []).filter((route) => {
    const available = route.availability?.status !== "unavailable" && route.availability?.configured !== false;
    return available && (!attachments.length || acceptsImages(route.inputTypes ?? model?.inputTypes));
  }), [model, attachments.length]);
  const routeSignature = routes.map((route) => `${route.provider}\u0000${route.providerModelId}`).join("\u0001");
  const selectedRoute = routes.find((route) => `${route.provider}\u0000${route.providerModelId}` === routeKey);
  const autoFallback = useMemo(() => {
    if (!autoMode || selectedRoute) return undefined;
    for (const item of models) {
      const route = (item.providerRoutes ?? []).find((candidate) => {
        const available = candidate.availability?.status !== "unavailable" && candidate.availability?.configured !== false;
        return available && (!attachments.length || acceptsImages(candidate.inputTypes ?? item.inputTypes));
      });
      if (route) return { model: item, route };
    }
    return undefined;
  }, [autoMode, selectedRoute, models, attachments.length]);
  const executionSelection = selectedRoute && model ? { model, route: selectedRoute } : autoFallback;
  const displayedAutoTrace = autoTrace ?? active?.auto_trace;
  const currentAutoEvent = activityTaskId === active?.task_id ? [...activity].reverse().find((event) => event.kind === "auto_model") : undefined;

  async function load() {
    const [taskData, modelData, projectData] = await Promise.all([
      api<{ tasks: Task[] }>("/api/persona/tasks"),
      api<{ models: Model[] }>("/api/models/for-node/ai.text"),
      api<Project[]>("/api/persona/projects")
    ]);
    setTasks(taskData.tasks); setModels(modelData.models); setProjects(projectData);
    setActiveId((value) => value || taskData.tasks[0]?.task_id || "");
    setModelId((value) => modelData.models.some((item) => item.id === value) ? value : modelData.models.find((item) => item.providerRoutes?.some((route) => route.availability?.configured !== false))?.id || modelData.models[0]?.id || "");
    setWorkspace((value) => value || projectData.flatMap((project) => project.resources).find((resource) => resource.available)?.resolved_path || "");
  }
  useEffect(() => {
    let disposed = false;
    void (async () => {
      await load();
      const data = await api<{ jobs: RunJob[] }>("/api/persona/jobs");
      if (disposed || !data.jobs.length) return;
      const job = [...data.jobs].sort((left, right) => String(right.startedAt).localeCompare(String(left.startedAt)))[0];
      await monitorJob(job.jobId, job.taskId);
    })().catch((reason) => { if (!disposed) setError(message(reason)); });
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    window.localStorage.setItem("jabberwock:model-preferences", JSON.stringify({
      autoMode, autoStrategy, manualModelId: modelId, manualRouteKey: routeKey
    }));
  }, [autoMode, autoStrategy, modelId, routeKey]);
  useEffect(() => {
    const link = ensureFavicon();
    if (busy !== "run") {
      document.title = "Jabberwock";
      link.type = "image/png";
      link.href = "/jabberwock-icon.png";
      return;
    }
    document.title = "● Jabberwock — работает";
    let frame = 0;
    const tick = () => { link.type = "image/svg+xml"; link.href = busyFavicon(frame++); };
    tick();
    const timer = window.setInterval(tick, 350);
    return () => window.clearInterval(timer);
  }, [busy]);
  useEffect(() => {
    if (autoMode) return;
    if (routes.some((route) => `${route.provider}\u0000${route.providerModelId}` === routeKey)) return;
    const first = routes[0]; setRouteKey(first ? `${first.provider}\u0000${first.providerModelId}` : "");
  }, [autoMode, modelId, routeSignature]);
  useEffect(() => { setAutoTrace(active?.auto_trace); }, [activeId, active?.auto_trace]);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      conversation.current?.scrollTo({ top: conversation.current.scrollHeight, behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activity.length, activity.at(-1)?.message, active?.last_response, activeId]);

  async function createTask() {
    if (!objective.trim()) return;
    setBusy("create"); setError("");
    try { const task = await api<Task>("/api/persona/tasks", { method: "POST", body: JSON.stringify({ objective }), headers: jsonHeaders }); setObjective(""); await load(); setActiveId(task.task_id); }
    catch (reason) { setError(message(reason)); } finally { setBusy(""); }
  }

  async function handoff() {
    const taskId = `codex-${new Date().toISOString().slice(0, 16).replace(/[-T:]/g, "")}`;
    setBusy("handoff"); setError("");
    try { await api("/api/persona/handoff", { method: "POST", body: JSON.stringify({ taskId }), headers: jsonHeaders }); await load(); setActiveId(taskId); }
    catch (reason) { setError(message(reason)); } finally { setBusy(""); }
  }

  async function continueInCodex() {
    if (!active || !workspace) return;
    setBusy("codex"); setError(""); setNotice("");
    try {
      const retry = codexRetry?.taskId === active.task_id && codexRetry.workspace === workspace ? codexRetry : undefined;
      const result = await api<CodexHandoffSuccess>(`/api/persona/tasks/${encodeURIComponent(active.task_id)}/continue-in-codex`, {
        method: "POST", headers: jsonHeaders, body: JSON.stringify({
          workspace,
          handoffPath: retry?.handoffPath,
          existingThreadId: retry?.existingThreadId
        })
      });
      setNotice(confirmedCodexNotice(result));
      setCodexRetry(undefined);
      await load(); setActiveId(active.task_id);
    } catch (reason) {
      const retry = codexRetryFromError(reason, active.task_id, workspace);
      setCodexRetry(retry);
      setError(message(reason));
      await load().catch(() => undefined);
      setActiveId(active.task_id);
    } finally { setBusy(""); }
  }

  async function returnFromCodex() {
    if (!active) return;
    setBusy("return-codex"); setError("");
    try {
      await api("/api/persona/handoff", {
        method: "POST", headers: jsonHeaders,
        body: JSON.stringify({ taskId: active.task_id, objective: active.objective, matchingTask: true })
      });
      await load(); setActiveId(active.task_id);
    } catch (reason) { setError(message(reason)); } finally { setBusy(""); }
  }

  async function deleteTask(task: Task) {
    if (!window.confirm(`Удалить задачу «${taskTitle(task, 80)}»?\n\nОна исчезнет из списка, но останется в корзине PersonaCore для восстановления.`)) return;
    setBusy(`delete:${task.task_id}`); setError("");
    try {
      await api(`/api/persona/tasks/${encodeURIComponent(task.task_id)}`, { method: "DELETE" });
      const remaining = tasks.filter((item) => item.task_id !== task.task_id);
      setTasks(remaining);
      if (activeId === task.task_id) { setActiveId(remaining[0]?.task_id ?? ""); setPrompt(""); setAttachments([]); }
    } catch (reason) { setError(message(reason)); } finally { setBusy(""); }
  }

  async function run() {
    if (!active || !executionSelection) return;
    setBusy("run"); setError(""); setAutoTrace(undefined); setActivityTaskId(active.task_id); setActivity([{ at: new Date().toISOString(), kind: "start", message: autoMode ? "Передаю задачу Auto Router…" : "Передаю текущий запрос модели…" }]);
    try {
      const started = await api<{ jobId: string }>(`/api/persona/tasks/${encodeURIComponent(active.task_id)}/run/start`, {
        method: "POST", headers: jsonHeaders, body: JSON.stringify({
          prompt, model: executionSelection.model.canonicalModelId ?? executionSelection.model.id,
          executionProvider: executionSelection.route.provider, providerModelId: executionSelection.route.providerModelId,
          autoMode, autoStrategy,
          workspace, allowWrite, allowShell, maxSteps: 32,
          attachments: attachments.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
        })
      });
      await monitorJob(started.jobId, active.task_id);
    } catch (reason) { setError(message(reason)); setJobStatus("failed"); setBusy(""); }
  }

  async function monitorJob(nextJobId: string, taskId: string) {
    if (monitoringJob.current === nextJobId) return;
    monitoringJob.current = nextJobId;
    setJobId(nextJobId); setJobStatus("running"); setBusy("run"); setActivityTaskId(taskId); setActiveId(taskId);
    try {
      let job: RunJob;
      let failures = 0;
      while (true) {
        try {
          job = await api<RunJob>(`/api/persona/jobs/${encodeURIComponent(nextJobId)}`);
          failures = 0;
          setJobStatus(job.status);
          setActivity(job.events.length ? job.events : [{ at: job.updatedAt, kind: "running", message: "Процесс запущен; ожидаю первый сигнал…" }]);
        } catch (reason) {
          failures += 1;
          if (failures >= 20) throw reason;
          setActivity((current) => current.at(-1)?.kind === "reconnecting" ? current : [...current, {
            at: new Date().toISOString(), kind: "reconnecting", message: "Связь со SnarkRoute пропала. Jabberwock переподключается; задача не забыта.",
          }]);
          await delay(Math.min(5_000, 750 * failures));
          continue;
        }
        if (job.status !== "running") break;
        await delay(850);
      }
      if (job.status === "cancelled") return;
      if (job.status === "failed") throw new Error(job.error || "Jabberwock завершил задачу с ошибкой.");
      if (!job.result?.state) throw new Error("Jabberwock не вернул состояние задачи.");
      setAutoTrace(job.result.state.auto_trace);
      setPrompt(""); setAttachments([]); await load(); setActiveId(job.result.state.task_id);
    } finally {
      monitoringJob.current = "";
      setJobId(""); setBusy(""); setStopping(false);
    }
  }

  async function stopRun() {
    if (!jobId || jobStatus !== "running") return;
    setStopping(true); setError("");
    try {
      const job = await api<RunJob>(`/api/persona/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
      setJobStatus(job.status); setActivity(job.events);
    } catch (reason) { setError(message(reason)); setStopping(false); }
  }

  async function addImages(files: FileList | File[]) {
    const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (!images.length) return;
    if (attachments.length + images.length > 8) { setError("К одной задаче можно добавить до 8 изображений за раз."); return; }
    const oversized = images.find((file) => file.size > 10 * 1024 * 1024);
    if (oversized) { setError(`Файл «${oversized.name}» больше 10 МБ.`); return; }
    try {
      const added = await Promise.all(images.map(async (file) => ({
        id: crypto.randomUUID(), name: file.name || "clipboard-image.png", mimeType: file.type,
        dataBase64: await readDataUrl(file)
      })));
      setAttachments((current) => [...current, ...added]); setError("");
    } catch (reason) { setError(message(reason)); }
  }

  function pasteImages(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.items).filter((item) => item.kind === "file" && item.type.startsWith("image/")).map((item) => item.getAsFile()).filter((file): file is File => Boolean(file));
    if (!files.length) return;
    event.preventDefault(); void addImages(files);
  }

  return <div className="personaPage">
    <aside className="taskRail">
      <a className="backLink" href="/"><ArrowLeft /> Мастерская</a>
      <div className="personaMark"><img src="/jabberwock-icon.png" alt="" /><div><strong>Jabberwock</strong><small>общая память · любой маршрут</small></div></div>
      <button className="handoffButton" onClick={() => void handoff()} disabled={Boolean(busy)}><Sparkles /> Подхватить этот Codex</button>
      <button className="continueCodexButton" onClick={() => void continueInCodex()} disabled={!active || !workspace || Boolean(busy)}>{busy === "codex" ? <LoaderCircle className="spin" /> : <ArrowRight />} {codexRetry && codexRetry.taskId === active?.task_id && codexRetry.workspace === workspace ? "Повторить передачу в Codex" : "Продолжить в Codex"}</button>
      {active?.last_codex_handoff ? <button className="returnCodexButton" onClick={() => void returnFromCodex()} disabled={Boolean(busy)}>{busy === "return-codex" ? <LoaderCircle className="spin" /> : <ArrowLeft />} Забрать из Codex</button> : null}
      <div className="newTask"><textarea value={objective} onChange={(event) => setObjective(event.target.value)} placeholder="Новая задача…" /><button onClick={() => void createTask()} disabled={!objective.trim() || Boolean(busy)}><Plus /> Создать</button></div>
      <div className="taskList">{tasks.map((task) => <div className={`taskListItem ${task.task_id === activeId ? "active" : ""}`} key={task.task_id}><button className="taskSelect" onClick={() => setActiveId(task.task_id)} title={cleanTaskText(task.objective)}><strong>{taskTitle(task, 64)}</strong><small><Clock3 /> {task.phase} · шаг {task.step}</small></button><button className="taskDelete" onClick={() => void deleteTask(task)} disabled={Boolean(busy)} title="Удалить задачу" aria-label={`Удалить задачу ${taskTitle(task, 40)}`}>{busy === `delete:${task.task_id}` ? <LoaderCircle className="spin" /> : <Trash2 />}</button></div>)}</div>
    </aside>
    <main className="agentWorkspace">
      <header><div><span className="eyebrow">Независимый локальный агент</span><h1 title={active ? cleanTaskText(active.objective) : undefined}>{active ? taskTitle(active, 150) : "Выберите или создайте задачу"}</h1></div><div className="agentHeaderStatus"><BonsaiRuntimeControl onStatusChange={(status) => { if (status === "ready" || status === "stopped") void load(); }} /><span className={`taskState ${active?.status === "complete" ? "complete" : ""}`}>{active?.status ?? "нет задачи"}</span></div></header>
      {error ? <div className="errorBanner">{error}</div> : null}
      {notice ? <div className="successBanner">{notice}</div> : null}
      <section className="controlPanel">
        <label className={autoMode ? "manualSelector muted" : "manualSelector"}><span>Модель</span><select value={modelId} disabled={autoMode} onChange={(event) => setModelId(event.target.value)}>{models.map((item) => <option key={item.id} value={item.id}>{item.displayName}{modelIsOffline(item) ? " · offline" : ""}</option>)}</select></label>
        <label className={autoMode ? "manualSelector muted" : "manualSelector"}><span>Маршрут SnarkRoute</span><select value={routeKey} disabled={autoMode} onChange={(event) => setRouteKey(event.target.value)}>{routes.length ? routes.map((route) => <option key={`${route.provider}:${route.providerModelId}`} value={`${route.provider}\u0000${route.providerModelId}`}>{route.provider}</option>) : <option value="">runtime offline</option>}</select></label>
        <label><span>Проект</span><select value={workspace} onChange={(event) => setWorkspace(event.target.value)}>{projects.flatMap((project) => project.resources.filter((resource) => resource.available && resource.resolved_path).map((resource) => <option key={`${project.project_id}:${resource.role}`} value={resource.resolved_path}>{project.name} · {resource.role}</option>))}</select></label>
        <div className="autoControls"><label><input type="checkbox" checked={autoMode} onChange={(event) => setAutoMode(event.target.checked)} /> Автовыбор модели</label>{autoMode ? <select aria-label="Стратегия автовыбора" value={autoStrategy} onChange={(event) => setAutoStrategy(event.target.value as AutoStrategy)}><option value="economy">Экономная</option><option value="balanced">Сбалансированная</option><option value="quality">Максимум качества</option></select> : null}</div>
        <div className="permissions"><label><input type="checkbox" checked={allowWrite} onChange={(event) => setAllowWrite(event.target.checked)} /> изменять файлы</label><label><input type="checkbox" checked={allowShell} onChange={(event) => setAllowShell(event.target.checked)} /> запускать инструменты</label></div>
      </section>
      {autoMode && (currentAutoEvent || displayedAutoTrace) ? <aside className="autoStatus"><strong>Автовыбор ✓</strong><span>{currentAutoEvent?.message ?? autoModelSummary(displayedAutoTrace)}</span>{displayedAutoTrace ? <small>{autoCostSummary(displayedAutoTrace)}</small> : null}</aside> : null}
      <section className="conversation" ref={conversation}>
        {activityTaskId === active?.task_id && (jobStatus || activity.length) ? <aside className={`activityPanel ${jobStatus}`}><div className="activityHeader">{jobStatus === "running" ? <LoaderCircle className="spin" /> : jobStatus === "cancelled" || jobStatus === "failed" ? <X /> : <CheckCircle2 />}<strong>{jobStatus === "running" ? "Jabberwock работает" : jobStatus === "cancelled" ? "Остановлено" : jobStatus === "failed" ? "Завершено с ошибкой" : "Последний запуск завершён"}</strong><small>{activity.at(-1) ? `сигнал ${formatActivityTime(activity.at(-1)!.at)}` : ""}</small></div><div className="activityList">{activity.map((event, index) => <div key={`${event.at}-${index}`} className={`activityEvent ${event.kind}`}><span /> <p>{event.message}</p></div>)}</div></aside> : null}
        {active?.last_response ? <article className="agentReply"><span><Brain /> Jabberwock</span><p>{active.last_response}</p></article> : <div className="emptyAgent"><img src="/jabberwock-icon.png" alt="" /><h2>Контекст готов</h2><p>PersonaCore передаст память и состояние задачи выбранной модели через SnarkRoute.</p></div>}
      </section>
      <footer className="composer">
        {attachments.length ? <div className="attachmentStrip">{attachments.map((attachment) => <div className="attachmentPreview" key={attachment.id}><img src={attachment.dataBase64} alt={attachment.name} /><span>{attachment.name}</span><button type="button" aria-label={`Убрать ${attachment.name}`} onClick={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}><X /></button></div>)}</div> : null}
        <input ref={attachmentInput} className="fileInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple onChange={(event) => { if (event.target.files) void addImages(event.target.files); event.target.value = ""; }} />
        <button className="attachButton" type="button" title="Прикрепить изображение" aria-label="Прикрепить изображение" onClick={() => attachmentInput.current?.click()} disabled={!active || busy === "run"}><Paperclip /></button>
        <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} onPaste={pasteImages} placeholder="Что делаем дальше? Вставьте картинку через Ctrl+V" disabled={!active || busy === "run"} />
        {jobStatus === "running" ? <button className="stopButton" onClick={() => void stopRun()} disabled={stopping}>{stopping ? <LoaderCircle className="spin" /> : <X />} {stopping ? "Останавливаю…" : "Остановить"}</button> : <button className="runButton" onClick={() => void run()} disabled={!active || !executionSelection || Boolean(busy)}><Send /> Выполнить</button>}
        {!autoMode && model && !routes.length ? <div className="imageRouteWarning">Модель видна в каталоге, но её runtime сейчас offline.</div> : attachments.length && !executionSelection ? <div className="imageRouteWarning">Нет доступного маршрута с поддержкой изображений.</div> : null}
      </footer>
    </main>
  </div>;
}

const jsonHeaders = { "Content-Type": "application/json" };
async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, { ...init, headers: { ...await ownerHeaders(), ...Object.fromEntries(new Headers(init?.headers).entries()) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiRequestError(response.status, body);
  return body as T;
}
function message(value: unknown) { return humanError(value); }
function acceptsImages(inputTypes?: string[]) { return (inputTypes ?? []).some((type) => type.toLowerCase().includes("image")); }
function modelIsOffline(model: Model) { return Boolean(model.providerRoutes?.length) && model.providerRoutes!.every((route) => route.availability?.status === "unavailable" || route.availability?.configured === false); }
function readDataUrl(file: File): Promise<string> { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error ?? new Error("Не удалось прочитать изображение.")); reader.readAsDataURL(file); }); }
function delay(milliseconds: number) { return new Promise((resolve) => window.setTimeout(resolve, milliseconds)); }
function formatActivityTime(value: string) { const date = new Date(value); return Number.isNaN(date.valueOf()) ? "только что" : date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
function autoModelSummary(trace?: AutoTrace) {
  if (!trace?.final_model) return "Модель будет выбрана по возможностям, цене и ожидаемому числу попыток.";
  return `Текущая модель: ${trace.final_model.display_name ?? trace.final_model.model} → ${trace.final_model.provider}. ${trace.final_model.reason}`;
}
function autoCostSummary(trace: AutoTrace) {
  const calls = trace.attempts.filter((attempt) => attempt.result_status === "succeeded").length;
  const path = trace.escalations.map((item) => `${item.from?.display_name ?? item.from?.model ?? "?"} → ${item.to?.display_name ?? item.to?.model ?? "?"}`).join(" · ");
  return `Потрачено: ~$${trace.total_cost.toFixed(6)} · ${calls} выз. · ${trace.total_tokens.toLocaleString("ru-RU")} токенов${path ? ` · ${path}` : ""}`;
}
function ensureFavicon() { let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]'); if (!link) { link = document.createElement("link"); link.rel = "icon"; document.head.append(link); } return link; }
function busyFavicon(frame: number) { const angle = (frame % 8) * 45; return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#16101c"/><circle cx="32" cy="32" r="21" fill="none" stroke="#553820" stroke-width="7"/><path d="M32 11a21 21 0 0 1 19 12" fill="none" stroke="#ffc04d" stroke-width="7" stroke-linecap="round" transform="rotate(${angle} 32 32)"/><circle cx="32" cy="32" r="6" fill="#ffb52f"/></svg>`)}`; }
function cleanTaskText(value: string) {
  const decoder = document.createElement("textarea");
  decoder.innerHTML = value;
  const plain = decoder.value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const marker = /##\s*My request(?: for Codex)?:\s*/i.exec(plain);
  return marker ? plain.slice(marker.index + marker[0].length).trim() : plain;
}
function taskTitle(task: Task, limit: number) {
  const text = cleanTaskText(task.objective) || cleanTaskText(task.display_title || "");
  if (text.length <= limit) return text;
  const clipped = text.slice(0, limit - 1).replace(/\s+\S*$/, "").replace(/[\s,;:—-]+$/, "");
  return `${clipped || text.slice(0, limit - 1)}…`;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
