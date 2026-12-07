import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QuotaLedger } from "../../server/src/agent-ops/quota-ledger";
import { AutomationPolicyPanel } from "./AutomationPolicyPanel";

describe("subscription automation controls", () => {
  it.each([false, true])("renders four separately named full-range sliders using saved server values (compact: %s)", compact => {
    const ledger = new QuotaLedger(); ledger.restore({ limits: { subscriptionUsageCapPercent: { codex: { five_hour: 43, week: 82 }, claude: { five_hour: 50, week: 47 } }, ownerPaused: { claude: { since: "2026-11-09" } } } });
    const html = renderToStaticMarkup(<AutomationPolicyPanel apiBase="" owner compact={compact} initialPolicy={ledger.automationPolicy()} />);
    expect(html).not.toContain("disabled=");
    expect((html.match(/type="range"/g) ?? []).length).toBe(4); expect((html.match(/min="0" max="100"/g) ?? []).length).toBe(4);
    expect(html).toContain('value="43"'); expect(html).toContain('value="82"'); expect(html).toContain('aria-label="Codex CLI: Пятчасовой лимит"'); expect(html).toContain('aria-label="Claude Code: Недельный лимит"');
    expect(html).toContain(`id="${compact ? "card-automation" : "automation"}-codex-five_hour"`);
    if (!compact) expect(html).toContain("Разрешать облачным исполнителям (OpenCode, API-модели каталога) брать работу, когда подписки закрыты");
  });
  it.each([false, true])("disables mutations for an anonymous visitor (compact: %s)", compact => {
    const html = renderToStaticMarkup(<AutomationPolicyPanel apiBase="" owner={false} compact={compact} initialPolicy={new QuotaLedger().automationPolicy()} />);
    expect(html).toContain("disabled=");
    if (!compact) { expect(html).toContain("Расход: неизвестен"); expect(html).toContain("Остаток: неизвестен"); expect(html).not.toContain("Расход: 0%"); expect(html).toContain("Переходить на подходящие локальные модели и агенты"); }
    else expect(html).toContain("Войдите как владелец");
  });
});
