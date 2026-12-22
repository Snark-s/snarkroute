"""Stage E. Real launcher and temporary Fastify queue, simulated telemetry and faults, no network."""
import os
import runpy
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright

pr = runpy.run_path(str(Path(__file__).with_name("project-context-check.py")))
base, app, origin, prefix = (pr[k] for k in ("base", "LAUNCHER", "ORIGIN", "ROOT"))
class Queue(pr["Library"]):
    def __init__(self):
        self.node = subprocess.Popen(["node", "--import", "tsx", "scripts/workshop-systems-fixture.ts"],
                                     cwd=app.parent / "server", stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, encoding="utf8")
        self.fixture = self.read()


profiles = prefix + "mode/profiles"
performance = prefix + "workshop-performance"
watched = prefix + "mode/watched-apps"
names = ["graphics", "regular", "night", "away", "free", "render"]


class Stand(base["Stand"]):
    def __init__(self, context, dist, queue):
        self.queue = queue
        self.writes = []
        self.outage = {}
        super().__init__(context, dist, {"owner": {"automationPolicy": {}}})
        self.replies["/api/health"].pop("backendVersion")
        self.replies["/api/health"]["launchSource"] = dict(revision="a" * 40, sourceHash="b" * 64, dirty=False)
        self.replies["/api/system/versions"] = {"ok": True, "checkedAt": "2026-12-22T10:00:00Z", "components": [
            dict(id="forma", label="Forma", installed=True, process="not_found", restart="no"),
            dict(id="tove", label="Tove", installed=True, version="1.4", revision="0123456789ab", process="running",
                 startedAt="2026-12-22T08:00:00Z", restart="needed", reason="После запуска изменились файлы программы: 2")]}

    def serve(self, route):
        request = route.request
        uri = urlsplit(request.url)
        path = uri.path
        if not request.url.startswith(origin + "/"):
            return super().serve(route)
        if path in self.outage:
            return route.fulfill(status=self.outage[path], json={"error": "Нет доступа к источнику"})
        if path in [base["STATUS"], profiles, performance, watched, "/api/sentinel"] or path.startswith(profiles + "/"):
            if request.method != "GET":
                self.writes.append((request.method, path))
            self.calls[path] += 1
            response = self.queue.send(method=request.method, path=path + ("?" + uri.query if uri.query else ""),
                                       owner=request.headers.get(base["HEADER"]) == "fixture-owner",
                                       body=request.post_data_json if request.post_data else None)
            return route.fulfill(status=response["status"], json=response["body"])
        if request.method == "GET" and path.startswith("/api/") and path not in self.replies:
            return route.fulfill(status=503, json={"error": "Сервис отключён на стенде"})
        return super().serve(route)


def run(browser, dist, queue):
    context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
    stand = Stand(context, dist, queue)
    page = context.new_page()
    page.set_default_timeout(11000)
    page.on("pageerror", lambda err: stand.errors.append(str(err)))
    page.goto(origin + "/#system&owner-code=test-workshop")
    versions = page.locator(".workshopVersions").first
    expect(versions).to_contain_text("Сервер aaaaaaaaaaaa", timeout=20000)
    versions.get_by_text("Смотритель", exact=True).click()
    for piece in ["Требуется перезапуск", "требует пересборки", "требуют проверки 1", "с ошибкой у 1",
                  "Пакеты собраны раньше последней правки исходников: kie. Требуются сборка и перезапуск сервера."]:
        expect(versions).to_contain_text(piece)
    assert stand.calls["/api/system/versions"] == 0, "the version list must not be read while closed"
    versions.get_by_text("Версии приложений", exact=True).click()
    expect(versions).to_contain_text("Требуют перезапуска: 1")
    expect(versions).to_contain_text("Tove · версия 1.4 · Git 01234567")
    expect(versions).to_contain_text("требуется перезапуск (После запуска изменились файлы программы: 2)")
    expect(versions).to_contain_text("Forma · процесс не найден")
    profile = page.locator("details").filter(has=page.get_by_text("Профили ресурсов", exact=True)).last
    profile.locator("summary").first.click()
    selector = profile.locator("select")
    expect(selector.locator("option")).to_have_count(6)
    assert stand.calls[performance] == 0
    for name in names:
        selector.select_option(name)
        if name == "render":
            inputs = profile.locator("input")
            inputs.nth(1).fill("3000")
            inputs.nth(2).fill("1024")
            expect(profile).to_contain_text("свободно 21968 МиБ, после резерва останется 18968 МиБ")
            expect(profile).to_contain_text("свободно 6144 МиБ, после резерва останется 5120 МиБ")
            expect(profile).to_contain_text("Новые лёгкие фоновые задачи будут ждать")
        with page.expect_response(lambda response: response.url.endswith("/" + name + "/apply")) as saved:
            profile.get_by_text("Применить профиль", exact=True).click()
        assert saved.value.status == 200
        expect(selector.locator("option[value='" + name + "']")).to_contain_text("действует")
    profile.get_by_text("Наблюдение за нагрузкой приложений").click()
    profile.locator("textarea").fill("Blender.exe, BLENDER, Photoshop.exe")
    profile.get_by_text("Сохранить список", exact=True).click()
    expect(profile.locator("textarea")).to_have_value("blender, photoshop")
    result = queue.send(action="restart")
    state = result["persisted"]
    assert result["tasks"] == 1 and state["manual"]["profileId"] == "render"
    assert state["ownerApps"] == ["blender", "photoshop"] and state["profiles"]["render"]["reserveRamMiB"] == 3000
    print("Verified six profiles and persisted mode, reserves, watched apps and task", flush=True)
    report = page.locator("details").filter(has=page.get_by_text("Эффективность Мастерской", exact=True)).last
    report.locator("summary").first.click()
    for period in ["week", "day", "month"]:
        report.locator("select").select_option(period)
        expect(report).to_contain_text("Повреждено журналов · 1")
        expect(report).to_contain_text("учтено 0 из 1")
        expect(report).to_contain_text("Макет книги")
    for width in [390, 1280, 1366, 1440, 1920]:
        page.set_viewport_size({"width": width, "height": 820})
        page.wait_for_timeout(120)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), width
    # A previously visited period may be served from the two-minute cache.
    # Require a real new request, including the response code, for each fault.
    for status in (503, 403, 200):
        if status == 200:
            stand.outage.pop(performance)
        else:
            stand.outage[performance] = status
        page.goto(origin + "/#system&owner-code=test-workshop")
        page.reload()
        expect(page.locator(".workshopVersions").first).to_contain_text("Сервер aaaaaaaaaaaa")
        with page.expect_response(lambda r: performance in r.url) as answer:
            report.locator("summary").first.click()
        assert answer.value.status == status, answer.value.status
        if status == 200:
            expect(report).to_contain_text("Повреждено журналов · 1")
        else:
            expect(report.locator("[role=status]").first).to_be_visible()
            expect(report.locator("dl")).to_have_count(0)
    assert queue.send(method="GET", path=performance, owner=False)["status"] == 401
    assert queue.send(method="POST", path=profiles + "/free/apply", owner=False)["status"] == 401
    assert stand.writes == [("POST", profiles + "/" + name + "/apply") for name in names] + [("PUT", watched)]
    assert not stand.errors, stand.errors
    print("Three periods, missing measurements, 503 recovery, anonymous denial, version drift, five widths, no dispatches", flush=True)
    context.close()


if __name__ == "__main__":
    temp = app.parents[1] / ".workshop-preview-data"
    temp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temp) as folder:
        dist = Path(folder) / "launcher"
        pr["build"](app, dist, origin)
        print("Built launcher", flush=True)
        api = Queue()
        try:
            with sync_playwright() as pw:
                chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
                browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
                try:
                    run(browser, dist, api)
                finally:
                    browser.close()
        finally:
            api.close()
