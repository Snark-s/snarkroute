"""Full launcher and Boojum builds, a temporary library and queue. No listening ports or host app actions."""
import json
import os
import re
import runpy
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit, unquote

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("dashboard-check.py")))
LAUNCHER = base["LAUNCHER"]
ORIGIN = base["ORIGIN"]
STUDIO = "http://127.0.0.1:4519"
CANVAS = "http://127.0.0.1:4520"
ROOT = "/api/agent-ops/"
LIB = "/api/libraries/projects"


def build(app, dist, origin):
    subprocess.run(["node", "node_modules/vite/bin/vite.js", "build", "--outDir", str(dist), "--logLevel", "error"],
                   cwd=app, check=True, env=dict(os.environ, VITE_WORKSHOP_ORIGIN=ORIGIN, VITE_WORKSHOP_PREVIEW="0",
                                                 VITE_LAUNCHER_CONTROL_PORT="4518", VITE_API_BASE_URL=origin))


class Library:
    def __init__(self):
        self.node = subprocess.Popen(["node", "--import", "tsx", "scripts/workshop-project-fixture.ts"],
                                     cwd=LAUNCHER.parent / "server", stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, encoding="utf8")
        self.fixture = self.read()

    def read(self):
        for line in self.node.stdout:
            if line.startswith("CHECK="):
                return json.loads(line[6:])
        raise RuntimeError("Fixture ended unexpectedly")

    def send(self, **message):
        self.node.stdin.write(json.dumps(message) + "\n")
        self.node.stdin.flush()
        return self.read()

    def close(self):
        self.node.stdin.close()
        assert self.node.wait(timeout=30) == 0


class ProjectStand(base["Stand"]):
    def __init__(self, context, dist, api):
        self.api = api
        self.saved = []
        self.canvas = False
        self.studio = dist.parent / "studio"
        super().__init__(context, dist, {"owner": {"automationPolicy": {}}})
        self.replies["/api/system/apps"] = {"apps": [
            dict(id="boojum", name="Boojum", url=STUDIO, running=True, icon="route"),
            dict(id="living-canvas", name="Живой холст", url=CANVAS, running=True, icon="route"),
        ]}

    def serve(self, route):
        request = route.request
        path = urlsplit(request.url).path
        if request.url.startswith(STUDIO + "/"):
            if request.method != "GET":
                self.errors.append("Unexpected Studio write " + path)
                return route.abort()
            asset = (self.studio / (unquote(path.lstrip("/")) or "index.html")).resolve()
            if asset.is_relative_to(self.studio) and asset.is_file():
                return route.fulfill(path=asset)
            return route.fulfill(status=503, json={"error": "Stand has no external providers"})
        if request.url.startswith(CANVAS + "/"):
            return route.fulfill(content_type="text/html", body="<main>Canvas</main>")
        if not request.url.startswith(ORIGIN + "/"):
            return super().serve(route)
        if path in ["/api/system/apps/boojum/open", "/api/system/apps/living-canvas/open"]:
            assert request.method == "POST"
            return route.fulfill(json={"url": STUDIO if "boojum" in path else CANVAS, "started": False})
        if path in [LIB, LIB + "/add", LIB + "/open"] or path in [
                ROOT + name for name in ("status", "owner-session", "project-context", "project-file", "project-card", "project-card/open-folder", "project-cards", "project-search", "project-route", "handoff/prepare")]:
            self.calls[path] += 1
            payload = request.post_data_json if request.post_data else None
            response = self.api.send(method=request.method, path=path,
                                     owner=request.headers.get(base["HEADER"]) == "fixture-owner", body=payload)
            if path == ROOT + "handoff/prepare" and response["status"] == 201:
                self.saved.append((response["body"]["taskId"], payload))
            if path == LIB + "/open" and response["status"] == 200:
                self.canvas = any(item["current"] and item["path"] == self.api.fixture["first"]
                                  for item in response["body"]["projects"])
            return route.fulfill(status=response["status"], json=response["body"])
        if path.startswith(LIB + "/") and path.endswith("/cover"):
            return route.fulfill(status=204)
        return super().serve(route)


def run(browser, dist, api):
    context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
    stand = ProjectStand(context, dist, api)
    page = context.new_page()
    page.set_default_timeout(12000)
    page.on("pageerror", lambda err: stand.errors.append(str(err)))
    page.on("console", lambda msg: print(msg.text[:160], flush=True) if msg.type == "error" and "resource" not in msg.text else None)
    page.goto(ORIGIN + "/#today&owner-code=test-workshop")
    expect(page.locator(".opsModeSelect select")).to_be_enabled(timeout=15000)
    draft = page.locator("#workshop-task-draft")
    text = "Подготовить заставку маяк"
    draft.fill(text)
    api.send(action="add-second")
    page.get_by_role("tab", name="Проекты", exact=True).click()
    page.get_by_role("button", name="Добавить папку", exact=True).click()
    page.get_by_label("Папка проекта").fill(api.fixture["first"])
    page.get_by_role("button", name="Добавить", exact=True).click()
    card = page.get_by_role("article", name="Маяк", exact=True)
    expect(card).to_contain_text("Цвет охра", timeout=16000)
    expect(card).to_contain_text("Сохранить зерно")
    expect(card).not_to_contain_text("Посторонн")
    card.get_by_text(re.compile("^Поручения и результаты")).click()
    expect(card.get_by_role("button", name="Утверждённый эскиз маяка")).to_be_visible()
    expect(card).to_contain_text("Принято")
    card.get_by_text(re.compile("^Материалы проекта")).click()
    card.get_by_label("Тип материала").select_option("reference")
    expect(card.get_by_text("references/маяк.png", exact=True)).to_be_visible()
    card.get_by_role("button", name="Версии", exact=True).first.click()
    expect(card.locator(".projectVersions")).to_contain_text("Сейчас")
    expect(card.locator(".projectVersions")).to_contain_text("не ведётся в git")
    card.get_by_label("Тип материала").select_option("reference")
    card.get_by_role("button", name="Просмотр", exact=True).first.click()
    image = card.locator(".projectPreview img")
    expect(image).to_be_visible()
    assert image.evaluate("img => img.decode().then(() => img.naturalWidth)") == 1
    card.get_by_role("button", name="Открыть в программе", exact=True).first.click()
    page.wait_for_timeout(500)
    assert api.send(action="opened")["opened"][-1].endswith("маяк.png")
    card.get_by_label("Тип материала").select_option("")
    versions = card.get_by_label("Версии и правки")
    versions.select_option("week")
    expect(card.get_by_text("result.txt", exact=True)).to_be_visible()
    versions.select_option("saved")
    expect(card.get_by_text("result.txt", exact=True)).to_have_count(0)
    versions.select_option("")
    card.get_by_label("Найти материал").fill("неон")
    card.get_by_role("button", name="Искать внутри файлов").click()
    expect(card.locator(".projectInside")).to_contain_text("PROJECT.md:8")
    card.get_by_label("Найти материал").fill("")
    # Outside the project and outside hidden folders, whose files are never attached.
    outside = tempfile.TemporaryDirectory(prefix="workshop-card-")
    loose = Path(outside.name).resolve() / "смета, итог.md"
    loose.write_text("Итого двенадцать", encoding="utf8")
    card.get_by_role("button", name="Изменить карточку").click()
    card.get_by_label("Описание", exact=True).fill("Фильм о северном маяке")
    card.locator(".projectCardForm").get_by_role("combobox", name="Статус").select_option("active")
    card.locator(".projectCardForm").get_by_role("combobox", name="Приоритет").select_option("high")
    card.get_by_label("Срок", exact=True).fill("2030-02-01")
    card.get_by_label("Отдельные файлы, по одному на строку").fill(str(loose))
    card.get_by_label("Другие папки проекта, по одной на строку").fill(api.fixture["second"] + "-нет")
    card.get_by_label("Boojum", exact=True).check()
    card.get_by_role("button", name="Сохранить карточку").click()
    expect(card.locator(".projectCard [role=status]")).to_contain_text("Не найдено")
    card.get_by_label("Другие папки проекта, по одной на строку").fill(str(loose.parent))
    card.get_by_role("button", name="Сохранить карточку").click()
    expect(card.locator(".projectCard")).to_contain_text("В работе · приоритет: высокий · срок 01.02.2030")
    expect(card).to_contain_text("Фильм о северном маяке")
    expect(card.get_by_text("привязан, лежит вне папки проекта")).to_be_visible()
    card.get_by_role("button", name=str(loose.parent), exact=True).click()
    expect(card.locator(".projectCard [role=status]")).to_contain_text("Папка открыта")
    assert Path(api.send(action="opened")["opened"][-1]) == loose.parent
    card.get_by_text(re.compile("^История изменений")).click()
    expect(card.get_by_text("Статус: пусто → В работе")).to_be_visible()
    card.get_by_text(re.compile("^Финансы")).click()
    expect(card).to_contain_text("Отдельного лимита у проекта нет")
    assert loose.read_text(encoding="utf8") == "Итого двенадцать"
    outside.cleanup()
    print("Project card with a refused folder, attached file, preview, open, text search and history passed", flush=True)
    card.get_by_label("Тип материала").select_option("route")
    for width in (390, 1280, 1366, 1440, 1920):
        page.set_viewport_size({"width": width, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), ("overflow", width)
    page.set_viewport_size({"width": 1366, "height": 768})
    print("Project added via library API, verified result, note, filters and five widths passed", flush=True)
    with context.expect_page() as opened:
        card.get_by_role("button", name="Открыть в Boojum").click()
    studio = opened.value
    studio.on("pageerror", lambda error: stand.errors.append(str(error)))
    expect(studio.locator(".react-flow__node").first).to_be_visible(timeout=25000)
    expect(studio).to_have_url(STUDIO + "/", timeout=20000)
    expect(studio.locator("body")).to_contain_text("Prompt")
    expect(page.get_by_text("Выполняется действие…")).to_have_count(0)
    assert studio.evaluate("window.opener === null")
    studio.close()
    with context.expect_page() as opened:
        card.get_by_role("button", name="Открыть в Canvas").click()
    canvas = opened.value
    expect(canvas).to_have_url(CANVAS + "/")
    assert stand.canvas
    canvas.close()
    print("Boojum imported the route. Real library switched Canvas project, app launch intercepted", flush=True)
    page.get_by_role("tab", name="Задачи", exact=True).click()
    page.get_by_role("tab", name="Проекты", exact=True).click()
    if not card.is_visible():
        page.locator(".projectCardButton").filter(has_text=re.compile("^Маяк$")).click()
    expect(card).to_be_visible()
    card.get_by_role("button", name="Подготовить поручение").click()
    expect(draft).to_have_value(text)
    page.reload()
    expect(page.locator(".opsModeSelect select")).to_be_enabled()
    expect(draft).to_have_value(text)
    page.get_by_text("Что войдёт в поручение", exact=True).click()
    content = page.locator(".projectDraft pre")
    for value in ("1920×1080", "Цвет охра", "Сохранить зерно", "маяк.route.yaml", api.fixture["prior"]):
        expect(content).to_contain_text(value)
    expect(content).not_to_contain_text("Посторонн")
    original = content.inner_text()
    submit = page.get_by_role("button", name="Подготовить к передаче", exact=True)
    submit.click()
    expect(page.get_by_role("link", name="Поручение готово к передаче")).to_be_visible(timeout=14000)
    expect(draft).to_have_value("")
    assert len(stand.saved) == 1
    task_id, body = stand.saved[0]
    assert body["workspace"] == api.fixture["first"] and body["projectId"]
    assert body["prompt"] == text and "context" not in body
    page.close()
    api.send(action="restart")
    api.send(method="POST", path=ROOT + "owner-session", body={})
    def get_task(path):
        response = api.send(method="GET", path=ROOT + "tasks/" + task_id + path, owner=True)
        assert response["status"] == 200
        return response["body"]
    saved = get_task("/handoff")
    task = get_task("")["task"]
    assert saved["prompt"]["version"] == 1 and saved["prompt"]["text"] == text + "\n\n" + original
    assert task["state"] == "paused" and task["attempts"] == [] and task["spec"]["projectId"] == body["projectId"]
    api.send(action="revise")
    replay = api.send(method="POST", path=ROOT + "handoff/prepare", body=body, owner=True)
    assert replay["status"] == 200 and replay["body"]["taskId"] == task_id
    updated = api.send(method="POST", path=ROOT + "project-context", body=body, owner=True)["body"]["context"]
    assert task_id in updated["prompt"] and "Обновлённое решение" in updated["prompt"]
    assert get_task("/handoff")["prompt"]["text"] == saved["prompt"]["text"]
    assert not stand.errors, stand.errors
    print("Preview equals saved prompt. Restart, deduplication, fresh follow-up, old snapshot and zero dispatches passed", flush=True)
    context.close()


if __name__ == "__main__":
    temp = LAUNCHER.parents[1] / ".workshop-preview-data"
    temp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temp) as folder:
        root = Path(folder)
        build(LAUNCHER, root / "launcher", ORIGIN)
        build(LAUNCHER.parent / "studio", root / "studio", STUDIO)
        print("Built launcher and Studio", flush=True)
        api = Library()
        try:
            with sync_playwright() as pw:
                chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
                browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
                try:
                    run(browser, root / "launcher", api)
                finally:
                    browser.close()
        finally:
            api.close()
