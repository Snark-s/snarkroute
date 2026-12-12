import { useEffect, useRef, useState } from "react";

const launchLabels = {
  light: "Лёгкий · 2 ГиБ",
  standard: "Стандартный · 8 ГиБ",
  ai: "Нейросети · 32 ГиБ",
  unlimited: "Без дополнительного лимита",
  custom: "Пользовательский",
};
type Profile = keyof typeof launchLabels;
type Rule = { profile: Profile; limit_mib?: number };
type Application = { path: string; rule?: Rule; env: string };
type Workflow = { name: string; rule: Rule };
type Policy = { default?: Rule; applications?: Record<string, Partial<Rule> & { allowed_env?: string[] }>; workflows?: Record<string, Rule> };
type Limits = { job_limit_bytes: number | null; process_limit_bytes: number | null };
type Job = Limits & { current_private_commit_bytes: number | null; peak_commit_bytes: number | null };
type Process = { current_commit_bytes: number | null; peak_commit_bytes: number | null };
type Sample = { id: string; pid: number; executable: string; workflow: string; profile: Profile; source: string;
  job: Job | null; process: Process | null; inheritedJob?: boolean | null; parent?: { immediate_job: Limits | null } };
type Status = { policy: Policy; revision: string; processes: Sample[]; applications: { alias: string; path: string; legacyLimit?: number }[]; workflows: string[] };
type Draft = { defaultRule?: Rule; apps: Application[]; flows: Workflow[] };
type Request = (path: string, init?: RequestInit) => Promise<unknown>;
const endpoint = "/desktop-memory/launch-profiles";
const sources: Record<string, string> = { built_in_default: "Встроенный профиль", owner_default: "Профиль по умолчанию",
  executable_config: "Конфигурация исполняемого файла", application: "Профиль приложения", workflow: "Профиль рабочего процесса" };

function formatBytes(bytes: number | null | undefined) {
  if (bytes == null) return "—";
  const mib = bytes / 1024 ** 2;
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} ГиБ` : `${Math.round(mib)} МиБ`;
}

function formatLimit(bytes: number | null | undefined) {
  return bytes === null ? "Без лимита" : formatBytes(bytes);
}

function toDraft(policy: Policy): Draft {
  return {
    defaultRule: policy.default,
    apps: Object.entries(policy.applications ?? {}).map(([path, { profile, limit_mib, allowed_env }]) => ({
      path, rule: profile ? { profile, limit_mib } : undefined, env: (allowed_env ?? []).join(", "),
    })),
    flows: Object.entries(policy.workflows ?? {}).map(([name, rule]) => ({ name, rule })),
  };
}

function ProfileInput({ value, label, fallback, disabled, onChange }: {
  value?: Rule; label: string; fallback?: string; disabled: boolean; onChange: (rule?: Rule) => void;
}) {
  return <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8 }}>
    <select aria-label={label} disabled={disabled} value={value?.profile ?? ""} onChange={event => {
      const profile = event.target.value as Profile | "";
      onChange(profile ? { profile, ...(profile === "custom" ? { limit_mib: 8192 } : {}) } : undefined);
    }}>
      {fallback && <option value="">{fallback}</option>}
      {Object.entries(launchLabels).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
    </select>
    {value?.profile === "custom" && <label>Лимит, МиБ <input aria-label={`${label}, лимит в МиБ`} type="number" min="1" step="1"
      disabled={disabled} value={value.limit_mib ?? ""} onChange={event => onChange({ profile: "custom", limit_mib: event.target.valueAsNumber || undefined })}/></label>}
  </span>;
}

export function BridgeLaunchProfiles({ request, visible }: { request: Request; visible: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [draft, setDraft] = useState<Draft>();
  const [revision, setRevision] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [filter, setFilter] = useState("");
  const current = useRef({ request, dirty, busy });
  current.current = { request, dirty, busy };

  useEffect(() => {
    if (!expanded || !visible) return;
    let pending = false;
    let active = true;
    async function refresh() {
      if (pending || current.current.busy) return;
      pending = true;
      try {
        const next = await current.current.request(endpoint) as Status;
        if (!active || current.current.busy) return;
        setStatus(next);
        if (!current.current.dirty) {
          setDraft(toDraft(next.policy));
          setRevision(next.revision);
          setError("");
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [expanded, visible]);

  function edit(next: Draft) {
    current.current.dirty = true;
    setDirty(true);
    setDraft(next);
    setMessage("");
  }

  async function save() {
    if (!draft || current.current.busy) return;
    const appPaths = draft.apps.map(app => app.path.trim().toLowerCase());
    const workflowNames = draft.flows.map(flow => flow.name);
    if (appPaths.includes("") || new Set(appPaths).size !== appPaths.length || new Set(workflowNames).size !== workflowNames.length) {
      setError("Укажи уникальный путь для каждого приложения и выбери каждый рабочий процесс один раз.");
      return;
    }
    current.current.busy = true;
    setBusy(true);
    setError("");
    try {
      const applications = Object.fromEntries(draft.apps.map(({ path, rule, env }) => [path.trim(), { ...rule,
        allowed_env: env.split(/[\s,]+/).filter(Boolean) }]));
      const policy = { default: draft.defaultRule, applications, workflows: Object.fromEntries(draft.flows.map(flow => [flow.name, flow.rule])) };
      const result = await request(endpoint, { method: "PUT", body: JSON.stringify({ revision, policy }) }) as Status;
      setStatus(result);
      setDraft(toDraft(result.policy));
      setRevision(result.revision);
      current.current.dirty = false;
      setDirty(false);
      setMessage("Профили сохранены. Они применяются к новым запускам.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      current.current.busy = false;
      setBusy(false);
    }
  }

  return <details className="secretaryContext" style={{ margin: "12px 0" }} open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><strong>Профили запуска SnarkBridge</strong></summary>
    {expanded && <div style={{ padding: "8px 0" }}>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {status && draft ? <>
        <p>Лимит commit охватывает выделенную память приложения и дочерних процессов, включая память, обеспеченную файлом подкачки.</p>
        <label>По умолчанию <ProfileInput label="Профиль запуска по умолчанию" value={draft.defaultRule} fallback="Встроенный · 2 ГиБ" disabled={busy}
          onChange={defaultRule => edit({ ...draft, defaultRule })}/></label>
        <h4>Приложения</h4>
        <datalist id="bridge-resource-apps">{status.applications.map(app => <option key={app.alias} value={app.path}>{app.alias}</option>)}</datalist>
        {draft.apps.map((app, index) => {
          function update(changes: Partial<Application>) {
            edit({ ...draft!, apps: draft!.apps.map((row, position) => position === index ? { ...row, ...changes } : row) });
          }
          return <div key={index} style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "8px 0" }}>
            <input aria-label={`Путь приложения ${index + 1}`} placeholder="C:\\путь\\приложение.exe" list="bridge-resource-apps" value={app.path} disabled={busy} onChange={event => update({ path: event.target.value })}/>
            <ProfileInput label={`Профиль приложения ${index + 1}`} value={app.rule} fallback="Наследовать профиль" disabled={busy} onChange={rule => update({ rule })}/>
            <input aria-label={`Разрешённые переменные приложения ${index + 1}`} placeholder="Имена переменных, через запятую" value={app.env} disabled={busy} onChange={event => update({ env: event.target.value })}/>
            <button type="button" disabled={busy} className="secretaryButton" onClick={() => edit({ ...draft, apps: draft.apps.filter((_, position) => position !== index) })}>Убрать</button>
          </div>;
        })}
        <button type="button" className="secretaryButton" disabled={busy} onClick={() => edit({ ...draft, apps: [...draft.apps, { path: "", rule: { profile: "standard" }, env: "" }] })}>Добавить приложение</button>
        {status.workflows.length > 0 && <>
          <h4>Штатные рабочие процессы</h4>
          {draft.flows.map((flow, index) => <div key={index} style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "8px 0" }}>
            <select aria-label={`Рабочий процесс ${index + 1}`} value={flow.name} disabled={busy} onChange={event => edit({ ...draft, flows: draft.flows.map((row, position) => position === index ? { ...row, name: event.target.value } : row) })}>
              {status.workflows.map(workflow => <option key={workflow} value={workflow} disabled={flow.name !== workflow && draft.flows.some(row => row.name === workflow)}>{workflow}</option>)}
            </select>
            <ProfileInput label={`Профиль рабочего процесса ${index + 1}`} value={flow.rule} disabled={busy} onChange={rule => {
              if (rule) edit({ ...draft, flows: draft.flows.map((row, position) => position === index ? { ...row, rule } : row) });
            }}/>
            <button type="button" disabled={busy} className="secretaryButton" onClick={() => edit({ ...draft, flows: draft.flows.filter((_, position) => position !== index) })}>Убрать</button>
          </div>)}
          <button type="button" className="secretaryButton" disabled={busy || draft.flows.length >= status.workflows.length} onClick={() => {
            const name = status.workflows.find(workflow => !draft.flows.some(flow => flow.name === workflow));
            if (name) edit({ ...draft, flows: [...draft.flows, { name, rule: { profile: "standard" } }] });
          }}>Добавить рабочий процесс</button>
        </>}
        <div style={{ display: "flex", gap: 8, margin: "14px 0" }}>
          <button type="button" className="secretaryButton primary" disabled={busy || !dirty} onClick={() => void save()}>Сохранить профили запуска</button>
          <button type="button" className="secretaryButton" disabled={busy || !dirty} onClick={() => {
            setDraft(toDraft(status.policy)); setRevision(status.revision); setDirty(false); setError("");
          }}>Отменить правки</button>
        </div>
        <h4>Активные запуски</h4>
        {status.processes.length ? <>
          <input aria-label="Поиск запущенного приложения" placeholder="Приложение или PID" value={filter} onChange={event => setFilter(event.target.value)}/>
          <div style={{ overflowX: "auto", marginTop: 8 }}><table style={{ width: "100%", textAlign: "left" }}>
            <thead><tr><th>Приложение</th><th>Профиль и источник</th><th>Дерево · commit / пик / предел</th><th>Процесс · commit / пик / предел</th></tr></thead>
            <tbody>{status.processes.filter(sample => `${sample.executable} ${sample.workflow} ${sample.pid}`.toLowerCase().includes(filter.toLowerCase())).map(sample => <tr key={sample.id}>
              <td title={sample.executable}>{sample.workflow || sample.executable.split(/[\\/]/).at(-1)} · {sample.pid}</td>
              <td>{launchLabels[sample.profile]}<br/><small>{sources[sample.source] ?? sample.source}</small>
                {sample.inheritedJob && <><br/><small>Есть унаследованный Job Object</small></>}</td>
              <td>{formatBytes(sample.job?.current_private_commit_bytes)} / {formatBytes(sample.job?.peak_commit_bytes)} / {formatLimit(sample.job?.job_limit_bytes)}</td>
              <td>{formatBytes(sample.process?.current_commit_bytes)} / {formatBytes(sample.process?.peak_commit_bytes)} / {formatLimit(sample.job?.process_limit_bytes)}</td>
            </tr>)}</tbody>
          </table></div>
        </> : <p>Нет активных запусков с измеренной памятью.</p>}
      </> : !error && <p role="status">Загружаю профили запуска…</p>}
    </div>}
  </details>;
}
