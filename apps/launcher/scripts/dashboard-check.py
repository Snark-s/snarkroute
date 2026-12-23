"""Run the built launcher in a disposable Chromium profile with all network requests intercepted."""
import argparse
import json
import os
import re
import subprocess
import tempfile
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

LAUNCHER = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1:4518"
STATUS = "/api/agent-ops/status"
POLICY = "/api/agent-ops/automation-policy"
SYSTEM_READS = {
    "/api/agent-ops/mode/profiles", "/api/agent-ops/workshop-performance",
    "/api/system/apps/snarkdeploy/status", "/api/system/model-exposure",
    "/api/system/snarkbridge", "/api/system/snarkbridge/y-access",
    "/api/snarkbrowser/status", "/api/agent-ops/provider-money",
}
RUNTIMES = "/api/system/local-runtimes"
MODE = "/api/system/park"
COZY = "/api/system/apps/cozyclay/status"
BEAM = "/api/system/apps/beamish/status"
CATALOG = "/api/models/for-node/local_video_upscale"
DK_NEURO = "/api/system/apps/dk-neuro/status"
SESSION = "/api/agent-ops/owner-session"
PUBLISHER = "/project-publisher/status"
VERSION = "/workshop-version.json"
HEADER = "x-snarkroute-owner-session"
# Classic horizontal tabs. «Студия» and «Библиотеки» came from the owner's main on 16 December 2026.
# The owner reordered them on 20 December 2026.
TABS = ["Секретарь", "Задачи", "Исследования", "Инструменты", "Агенты",
        "Библиотеки", "Студия", "Проекты", "Система"]
# No socket or external credentials. The same test login and status routes as the preview.
SNAPSHOT = """
import { openPreviewAgentOps } from "./scripts/workshop-preview-agent-ops.ts";
const api = await openPreviewAgentOps(process.argv[1], process.argv[2]);
try {
  const status = async session => (await api.inject({ method: "GET", path: "/api/agent-ops/status", session })).body;
  const login = await api.inject({ method: "POST", path: "/api/agent-ops/owner-session", body: { code: "test-workshop" } });
  if (login.status !== 200 || !login.body.session) throw Error("Test login failed");
  const owner = await status(login.body.session);
  if (owner.identity.kind !== "owner") throw Error("Missing test owner");
  process.stdout.write("FIXTURE=" + JSON.stringify({ owner, guest: await status() }) + "\\n");
} finally { await api.close(); }
"""


def fixture(directory):
    result = subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", SNAPSHOT,
                             ORIGIN, str(directory / "preview")],
                            cwd=LAUNCHER.parent / "server", stdout=subprocess.PIPE, check=True)
    return json.loads(next(line.removeprefix("FIXTURE=") for line in result.stdout.decode().splitlines()
                           if line.startswith("FIXTURE=")))


def build(dist):
    subprocess.run(["node", "node_modules/vite/bin/vite.js", "build", "--outDir", str(dist),
                    "--logLevel", "error"], cwd=LAUNCHER, check=True,
                   env=dict(os.environ, VITE_WORKSHOP_PREVIEW="1", VITE_LAUNCHER_CONTROL_PORT="4518", VITE_API_BASE_URL=ORIGIN))


def now():
    return datetime.now(timezone.utc).isoformat()


class Stand:
    def __init__(self, context, dist, sample):
        self.dist, self.sample = dist, sample
        self.calls = Counter()
        self.errors = []
        self.failures = set()
        self.cursors = []
        self.resumed = False
        self.replies = {
            "/api/health": dict(service="workshop-preview", apiVersion=1, snarkBrowserLiveVersion=2,
                                backendVersion="preview", startedAt=now(), preview=True),
            "/api/system/apps": dict(apps=[]),
            # Provider keys card of the owner's main, 21 December 2026: no key is configured on the stand.
            "/api/settings": dict(providers=[], settings={}),
            POLICY: dict(policy=sample["owner"]["automationPolicy"]),
            "/api/libraries/projects": dict(projects=[]),
            "/api/system/snarkbridge/pending": dict(pending=[]),
            "/api/system/secretary/questions": dict(pending=0, questions=[], checkedAt=now()),
            "/api/agent-ops/owner-questions": dict(questions=[], goalQuestions=[], grantRequests=[], activeGrants=[]),
            "/api/sentinel": dict(enabled=False, latest=None),
            RUNTIMES: dict(capturedAt=now(), runtimes=[], pressure=dict(level="idle", summary="Тест")),
            RUNTIMES + "/logs": dict(ok=True, services=[
                dict(id="example", label="Пример", logsAvailable=True,
                     sources=[dict(id="main", title="Проверка", available=True, size=32, owner="managed")])
            ]),
            MODE: dict(parked=False, runtimes=[], tasks=[]),
            COZY: dict(ok=True, running=False, managed=False, status="stopped"),
            BEAM: dict(ok=True, running=False, managed=False, status="stopped"),
            PUBLISHER: dict(ok=True, service="project-publisher-control", available=True,
                            running=False, healthy=False, external=False, operation=None),
            CATALOG: dict(modelCount=0, models=[]),
            "/api/agent-ops/project-cards": dict(ok=True, cards={}),
            # DK-Neuro card from the owner's main: not installed on the stand, so nothing can be started.
            DK_NEURO: dict(installed=False, imageReady=False, running=False, url="http://127.0.0.1:5187/", backend=False),
        }
        context.route("**/*", self.serve)
        # The Workshop opens with the tasks: an empty queue is enough for the board.
        ops = "/api/agent-ops/"
        self.replies.update({ops + "goals": dict(goals=[]), ops + "tasks": dict(tasks=[], total=0, revision="a"), ops + "registry": dict(items=[], sources={}),
                             ops + "schedules": dict(jobs=[]), ops + "secretary": dict(reports=[])})

    def serve(self, route):
        request = route.request
        path = urlsplit(request.url).path
        if not request.url.startswith(ORIGIN + "/"):
            self.errors.append("Blocked external " + path)
            return route.abort()
        if path == VERSION:
            self.calls[path] += 1
        if path.startswith("/api/") or path == PUBLISHER:
            self.calls[path] += 1
            if request.method == "POST" and path == SESSION and request.post_data_json == {"code": "test-workshop"}:
                return route.fulfill(json={"session": "fixture-owner"})
            if request.method != "GET":
                self.errors.append("Unexpected mutation " + path)
                return route.abort()
            if path in self.failures:
                return route.fulfill(status=503, json={"error": "Временный сбой"})
            if path == RUNTIMES + "/example/logs":
                cursor = parse_qs(urlsplit(request.url).query).get("cursor", [None])[0]
                self.cursors.append(cursor)
                line = "Первая строка" if cursor is None else "После возврата" if self.resumed else "До сворачивания"
                return route.fulfill(json=dict(ok=True, available=True, text=line + "\n",
                                               cursor=len(self.cursors), size=32, reset=False))
            if path == STATUS:
                owner = request.headers.get(HEADER) == "fixture-owner"
                return route.fulfill(json=self.sample["owner" if owner else "guest"])
            if path in self.replies:
                return route.fulfill(json=self.replies[path])
            self.errors.append("Unknown read " + path)
            return route.fulfill(status=404, json={"error": "Нет тестового ответа"})
        asset = (self.dist / (path.lstrip("/") or "index.html")).resolve()
        if asset.is_relative_to(self.dist) and asset.is_file():
            return route.fulfill(path=asset)
        return route.fulfill(status=404, body="")


def display_check(page, stand):
    draft = page.locator("#workshop-task-draft")
    text = "Проверка черновика. Оставить без запуска."
    draft.fill(text)
    tabs = page.get_by_role("tablist", name="Разделы мастерской")
    expect(tabs).to_have_attribute("aria-orientation", "horizontal")
    expect(tabs.get_by_role("tab")).to_have_count(len(TABS))
    labels = tabs.get_by_role("tab").evaluate_all("items => items.map(item => item.getAttribute('aria-label'))")
    assert labels == TABS, labels
    expect(page.locator(".launcherBrand img")).to_have_attribute("src", "/launcher-icon.png")
    assert page.locator(".launcherBrand img").evaluate("el => el.complete && el.naturalWidth > 0")
    for width, height in [(1920, 1080), (1440, 900), (1366, 768), (1280, 800), (390, 844)]:
        page.set_viewport_size(dict(width=width, height=height))
        for label, expanded in [("Свернуть табло", "true"), ("Развернуть табло", "false")]:
            button = page.get_by_role("button", name=label, exact=True)
            expect(button).to_have_attribute("aria-expanded", expanded)
            expect(button.locator("svg")).to_be_visible()
            expect(tabs).to_be_visible()
            assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), (width, label)
            if expanded == "false":
                line = page.locator(".workshopConsole.compact")
                if width >= 1280:
                    assert line.bounding_box()["height"] <= 48, (width, line.bounding_box())
                for control in (".computerResourcesLine", ".opsModeSelect select", ".terminalsButton", ".parkButton", ".stopAllButton"):
                    expect(line.locator(control)).to_be_visible()
                expect(line.locator(".runtimeDeckItems")).to_be_hidden()
            button.click()
        expect(draft).to_have_value(text)
    if os.environ.get("WORKSHOP_SHOTS"):
        shots = Path(os.environ["WORKSHOP_SHOTS"])
        page.set_viewport_size(dict(width=1868, height=900))
        page.screenshot(path=str(shots / "ui-open.png"))
        page.get_by_role("button", name="Свернуть табло", exact=True).click()
        page.screenshot(path=str(shots / "ui-line.png"))
        page.get_by_role("button", name="Развернуть табло", exact=True).click()
    tabs.get_by_role("tab", name="Проекты", exact=True).click()
    expect(draft).to_be_hidden()
    tabs.get_by_role("tab", name="Задачи", exact=True).click()
    expect(draft).to_have_value(text)
    page.reload()
    expect(draft).to_have_value(text)
    expect(page.locator(".opsModeSelect select")).to_be_enabled()
    assert not stand.errors, stand.errors
    print("Five viewports, tabs, logo, collapse arrow, navigation and draft reload passed", flush=True)


def inactive_check(page, stand):
    # Keep the settings panel mounted. The preview has no real backup, browser or bridge services.
    stand.failures.update(SYSTEM_READS)
    page.set_viewport_size({"width": 1366, "height": 768})
    page.get_by_role("tab", name="Система", exact=True).click()
    expect(page.locator(".opsQuotaControls")).to_be_visible()
    # Cards stand together: no wide block between them.
    order = page.locator("#workshop-panel-system > *").evaluate_all("items => items.map(item => getComputedStyle(item).gridColumnEnd === '-1')")
    assert order and order == sorted(order), order
    if os.environ.get("WORKSHOP_SHOTS"):
        page.set_viewport_size(dict(width=1868, height=1300))
        page.screenshot(path=str(Path(os.environ["WORKSHOP_SHOTS"]) / "ui-system.png"))
        page.set_viewport_size({"width": 1366, "height": 768})
    page.wait_for_timeout(700)
    assert stand.calls[POLICY] and not stand.errors, (stand.calls, stand.errors)
    page.get_by_role("tab", name="Задачи", exact=True).click()
    expect(page.locator(".opsQuotaControls")).to_be_hidden()
    page.wait_for_timeout(300)
    stand.calls.clear()
    page.wait_for_timeout(16_000)
    extra = {path: n for path, n in stand.calls.items() if path in SYSTEM_READS or path == POLICY}
    assert not extra, ("Inactive settings", extra)
    page.get_by_role("tab", name="Система", exact=True).click()
    expect(page.locator(".opsQuotaControls")).to_be_visible()
    page.wait_for_timeout(700)
    assert stand.calls[POLICY] == 1, stand.calls
    page.get_by_role("tab", name="Задачи", exact=True).click()
    stand.failures.difference_update(SYSTEM_READS)
    print("Inactive System panel paused and resumed with a single policy read", flush=True)


def readings_check(page, stand):
    def refresh():
        page.evaluate("window.dispatchEvent(new Event('snarkroute:agent-ops-changed'))")

    owner = stand.sample["owner"]
    mode = page.locator(".opsModeSelect select")
    ram = page.get_by_role("meter", name="RAM", exact=True)
    gpu = page.get_by_role("meter", name="Загрузка GPU")
    vram = page.get_by_role("meter", name="VRAM")
    heading = page.locator(".resourcesHeading small")
    gauge = page.locator(".opsBar a").filter(has_text="Codex")
    before = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    quota = dict(state="reported", windows=[
        dict(id="five_hour", label="5ч", usedPercent=25, observedAt=now()),
        dict(id="week", label="Неделя", usedPercent=100, observedAt=now())])
    owner["executors"] = [dict(id="codex_cli", label="Codex", tier="subscription",
                               probe=dict(installed=True, authenticated=True, checkedAt=now()),
                               ledger=dict(quota=quota, activeRuns=0), availability=dict(usable=True))]
    owner["executors"].append(dict(id="claude_code", label="Claude", tier="subscription",
                                   probe=dict(installed=True, authenticated=True, checkedAt=now()),
                                   ledger=dict(quota=dict(state="reported", observedAt=now(), usedPercent=60), activeRuns=0),
                                   availability=dict(usable=True)))
    owner["resources"] = dict(memory=dict(totalMiB=32768, usedMiB=8192), cpuCount=8,
                              gpu=dict(totalMiB=8192, usedMiB=4096, utilizationPercent=0))
    owner["mode"].update(source="schedule", mode="free")
    owner["manual"] = dict(mode="owner_busy", until=before)
    owner["queue"]["counts"]["running"] = 1
    refresh()
    expect(ram).to_have_attribute("aria-valuenow", "25")
    expect(vram).to_have_attribute("aria-valuenow", "50")
    expect(gpu).to_have_attribute("aria-valuenow", "0")
    expect(heading).to_have_text("онлайн")
    expect(mode).to_have_value("schedule")
    expect(mode.locator("option:checked")).to_contain_text("Компьютер свободен")
    claude = page.locator(".opsBar a").filter(has_text="Claude")
    expect(claude.locator(".quotaFill")).to_have_attribute("style", re.compile("width: 40%"))
    fills = gauge.locator(".quotaFill")
    expect(fills.first).to_have_attribute("style", re.compile("width: 75%"))
    expect(fills.last).to_have_attribute("style", re.compile("width: 0%"))
    # A single active queue timer serves the bar, gauges and the Today section.
    calls = stand.calls[STATUS]
    owner["resources"]["gpu"]["utilizationPercent"] = 87
    owner["queue"]["counts"]["running"] = 0
    expect(gpu).to_have_attribute("aria-valuenow", "87", timeout=4900)
    assert stand.calls[STATUS] == calls + 1, (calls, stand.calls)
    owner["mode"].update(source="manual", mode="owner_busy")
    owner["manual"] = dict(mode="owner_busy")
    owner["resources"]["gpu"].update(usedMiB=9000, utilizationPercent=101)
    quota["windows"][0].update(resetsAt=before)
    quota["windows"][1].update(observedAt="invalid")
    refresh()
    expect(mode).to_have_value("owner_busy")
    expect(heading).to_have_text("частично")
    expect(ram).to_have_attribute("aria-valuenow", "25")
    for field in (gpu, vram):
        expect(field).to_have_attribute("aria-valuetext", "нет данных")
        assert field.get_attribute("aria-valuenow") is None
    expect(fills).to_have_count(0)
    expect(gauge).not_to_have_attribute("title", re.compile("осталось|Invalid Date"))
    owner["resources"] = None
    quota.update(simulated=True)
    refresh()
    expect(heading).to_have_text("нет данных")
    expect(gauge).to_contain_text("симуляция")
    stand.failures.add(STATUS)
    refresh()
    expect(page.locator(".workshopStatusDot")).to_have_attribute("data-state", "stale")
    expect(heading).to_have_text("нет связи")
    expect(mode).to_be_disabled()
    expect(page.locator(".quotaFill")).to_have_count(0)
    expect(page.locator(".mode-offline")).to_have_count(1)
    stand.failures.clear()
    owner["resources"] = dict(memory=dict(totalMiB=8192, usedMiB=8192), cpuCount=8)
    owner["mode"].update(source="default", mode="background")
    owner["manual"] = None
    quota.clear()
    quota.update(state="unknown")
    refresh()
    expect(mode).to_be_enabled()
    expect(mode).to_have_value("schedule")
    expect(heading).to_have_text("частично")
    expect(ram).to_have_attribute("aria-valuenow", "100")
    expect(gauge.locator(".quotaUnknown")).to_have_text("?")
    expect(claude.locator(".quotaFill")).to_have_count(1)
    print("Memory, GPU, modes, quotas, one fast queue poll, outage and recovery passed", flush=True)


def runtime_check(page, stand):
    def refresh():
        page.evaluate("window.dispatchEvent(new Event('online'))")

    runtime = dict(id="upscale", label="Проверка моделей", state="ready", online=True, busy=False,
                   resourceClaim="resident", control=dict(canStart=False, canStop=True))
    stand.replies[RUNTIMES]["runtimes"] = [runtime]
    stand.replies[COZY].update(status="ready", running=True)
    stand.replies[BEAM].update(status="ready", running=True)
    stand.replies[CATALOG].update(modelCount=2, models=[
        dict(availability=dict(status="available")), dict(availability=dict(status="unavailable"))])
    tile = page.locator('[data-service-id="upscale"]')
    park = page.locator(".parkButton")
    refresh()
    expect(tile.locator(".runtimeMiniCatalog")).to_have_text("1/2")
    expect(park).to_be_enabled()
    # A stale parking status must not hide fresh model states.
    stand.failures.update({MODE, COZY, BEAM, CATALOG})
    runtime.update(state="loading", busy=True)
    refresh()
    expect(page.locator('[data-service-id="upscale"].loading')).to_have_count(1)
    expect(park).to_be_disabled()
    for service in ["cozyclay", "beamish"]:
        expect(page.locator(f'[data-service-id="{service}"] button')).to_be_disabled()
    expect(tile.locator(".runtimeMiniCatalog")).to_have_text("?")
    runtime.update(state="ready", busy=False)
    # No refresh event here. Active work must be picked up by the fast timer.
    expect(page.locator('[data-service-id="upscale"].ready')).to_have_count(1, timeout=4900)
    stand.failures.clear()
    stand.failures.add(RUNTIMES)
    stand.replies[MODE]["parked"] = True
    refresh()
    expect(park).to_have_attribute("aria-label", "Вернуть всё как было")
    expect(tile.locator("button")).to_be_disabled()
    expect(tile).to_have_class(re.compile(r"\bstale\b"))
    stand.failures.clear()
    refresh()
    expect(tile.locator("button")).to_be_enabled()
    expect(tile.locator(".runtimeMiniCatalog")).to_have_text("1/2")
    for service in ["cozyclay", "beamish"]:
        expect(page.locator(f'[data-service-id="{service}"] button')).to_be_enabled()
    print("Services, model counts, parking, fast refresh and recovery passed", flush=True)


def visibility(page, hidden):
    # Headless Chromium keeps both tabs visible. Exercise the native listener with a controlled signal.
    page.evaluate("""hidden => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }""", hidden)
    page.wait_for_timeout(240)


def log_check(page, stand):
    page.get_by_role("button", name="Терминалы", exact=True).click()
    expect(page.locator(".terminalView")).to_contain_text("Первая строка")
    visibility(page, True)
    stand.calls.clear()
    page.wait_for_timeout(2400)
    assert not stand.calls, ("Hidden tab", dict(stand.calls))
    index = len(stand.cursors)
    stand.resumed = True
    visibility(page, False)
    expect(page.locator(".terminalView")).to_contain_text("После возврата")
    expect(page.locator(".terminalView")).to_contain_text("Первая строка")
    assert stand.cursors[index] == str(index), stand.cursors
    page.get_by_title("Закрыть панель (процессы продолжат работу)").click()
    print("Hidden tab paused, journal resumed at its cursor", flush=True)


def measure(page, stand, name):
    page.wait_for_timeout(1600)
    stand.calls.clear()
    page.wait_for_timeout(60_000)
    count = sum(stand.calls.values())
    api = sum(n for path, n in stand.calls.items() if path.startswith("/api/"))
    print(name, json.dumps(dict(total=count, api=api, paths=dict(sorted(stand.calls.items())))), flush=True)
    return count


def run(browser, dist, sample, minutes):
    context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
    stand = Stand(context, dist, sample)
    page = context.new_page()
    page.set_default_timeout(7500)
    page.on("pageerror", lambda error: stand.errors.append(str(error)))
    page.goto(ORIGIN + "/#today")
    page.get_by_role("button", name="Войти как владелец", exact=True).first.click()
    mode = page.get_by_role("combobox", name="Режим компьютера", exact=True)
    expect(mode).to_be_enabled()
    # No questions: neither a zero nor a red circle.
    expect(page.locator(".secretaryTabCount")).to_have_count(0)
    expect(page.locator(".opsAttention")).to_have_count(0)
    expect(page.get_by_role("button", name="Свернуть табло")).to_have_attribute("aria-expanded", "true")
    print("Authenticated owner, startup", dict(stand.calls), stand.errors, flush=True)
    assert not stand.errors, stand.errors
    if minutes:
        total = measure(page, stand, "expanded")
        expect(mode).to_be_enabled()
        page.get_by_role("button", name="Свернуть табло").click()
        expect(page.locator(".workshopConsole.compact")).to_be_visible()
        collapsed = measure(page, stand, "collapsed")
        assert not stand.errors, stand.errors
        page.get_by_role("button", name="Развернуть табло").click()
        expect(mode).to_be_enabled()
        visibility(page, True)
        hidden = measure(page, stand, "hidden")
        visibility(page, False)
        assert total <= 20 and collapsed <= 20 and hidden == 0, (total, collapsed, hidden)
    log_check(page, stand)
    display_check(page, stand)
    inactive_check(page, stand)
    readings_check(page, stand)
    runtime_check(page, stand)
    assert not stand.errors, stand.errors
    context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--measure", action="store_true", help="Check three 60-second idle windows")
    args = parser.parse_args()
    base = LAUNCHER.parents[1] / ".workshop-preview-data"
    base.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base) as temp:
        folder = Path(temp)
        sample = fixture(folder)
        dist = folder / "dist"
        build(dist)
        with sync_playwright() as pw:
            chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
            browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
            try:
                run(browser, dist, sample, args.measure)
            finally:
                browser.close()
