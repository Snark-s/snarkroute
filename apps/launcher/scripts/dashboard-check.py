"""Run the built launcher in a disposable Chromium profile with all network requests intercepted."""
import argparse
import json
import os
import re
import subprocess
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

LAUNCHER = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1:4518"
STATUS = "/api/agent-ops/status"
RUNTIMES = "/api/system/local-runtimes"
MODE = "/api/system/park"
COZY = "/api/system/apps/cozyclay/status"
BEAM = "/api/system/apps/beamish/status"
CATALOG = "/api/models/for-node/local_video_upscale"
SESSION = "/api/agent-ops/owner-session"
PUBLISHER = "/project-publisher/status"
VERSION = "/workshop-version.json"
HEADER = "x-snarkroute-owner-session"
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
        }
        context.route("**/*", self.serve)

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
    expect(page.locator(".secretaryTabCount")).to_have_text("0")
    expect(page.get_by_role("button", name="Свернуть табло")).to_have_attribute("aria-expanded", "true")
    print("Authenticated owner, startup", dict(stand.calls), stand.errors, flush=True)
    assert not stand.errors, stand.errors
    if minutes:
        total = measure(page, stand, "expanded")
        expect(mode).to_be_enabled()
        page.get_by_role("button", name="Свернуть табло").click()
        expect(page.locator("#workshop-diagnostics")).to_be_hidden()
        collapsed = measure(page, stand, "collapsed")
        assert not stand.errors, stand.errors
        assert total <= 20 and collapsed <= 20, (total, collapsed)
        page.get_by_role("button", name="Развернуть табло").click()
    log_check(page, stand)
    runtime_check(page, stand)
    assert not stand.errors, stand.errors
    context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--measure", action="store_true", help="Check two 60-second idle windows")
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
