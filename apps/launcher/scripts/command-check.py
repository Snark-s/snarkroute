"""Exercise the command palette and file handoff with the disposable Workshop library and queue."""
import base64
import os
import re
import runpy
import shutil
import subprocess
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

project = runpy.run_path(str(Path(__file__).with_name("project-context-check.py")))
TABS = runpy.run_path(str(Path(__file__).with_name("dashboard-check.py")))["TABS"]
LAUNCHER, ORIGIN = project["LAUNCHER"], project["ORIGIN"]
ROOT = project["ROOT"]
HEADER = project["base"]["HEADER"]
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWZsAAAAASUVORK5CYII="
BUILD = LAUNCHER.parents[1] / ".workshop-preview-data"


class CommandStand(project["ProjectStand"]):
    def __init__(self, context, dist, api):
        super().__init__(context, dist, api)
        self.replies[ROOT + "catalog"] = {"entries": [
            dict(id="tools:voice", kind="tool_group", title="Синтезатор", summary="Text to speech",
                 permitted=True, status={"registered": True, "available": False}, cost="local", invoke="voice"),
            dict(id="tools:image", kind="tool_group", title="Редактор фото", summary="Image editing",
                 permitted=True, status={"registered": True, "available": None}, cost="local", invoke="image"),
            dict(id="service:factory", kind="service", title="Фабрика", summary="Пауза по расписанию",
                 permitted=True, status={"registered": True, "available": False}, cost="none", invoke="status"),
        ]}
        self.replies[ROOT + "registry"] = {"sources": {"factory": {"count": 1}}, "items": [
            dict(system="factory-jobs", externalId="job-1", title="Печать открыток", state="needs_owner", detail="Нужен макет", updatedAt="2026-12-20T10:00:00Z"),
            dict(system="factory", externalId="old", title="Готовое", state="done", updatedAt="2026-12-20T10:00:00Z"),
        ]}

    def serve(self, route):
        req = route.request
        url = urlsplit(req.url)
        if not req.url.startswith(ORIGIN + "/"):
            return super().serve(route)
        path = url.path
        if path == "/logs":
            return route.fulfill(path=self.dist / "index.html")
        if req.method == "GET" and ((path == ROOT + "tasks" and url.query.startswith("view=commands&"))
                or re.fullmatch(ROOT + r"tasks/t-[0-9a-f-]+/(?:result|media-result|text-result|changes)", path)):
            full = path + ("?" + url.query if url.query else "")
            reply = self.api.send(method="GET", path=full, owner=req.headers.get(HEADER) == "fixture-owner")
            return route.fulfill(status=reply["status"], json=reply["body"])
        # Optional panels in the other seven tabs have no running services.
        if req.method == "GET" and path.startswith("/api/") and path not in self.replies and path not in (
                project["LIB"], ROOT + "status") and not path.startswith(project["LIB"] + "/"):
            return route.fulfill(status=503, json={"error": "Служба не подключена к стенду"})
        return super().serve(route)


def check(page, stand, api, folder, media):
    page.set_default_timeout(8000)
    page.on("pageerror", lambda err: stand.errors.append(str(err)))
    page.goto(ORIGIN + "/#today&owner-code=test-workshop")
    expect(page.locator(".opsModeSelect select")).to_be_enabled(timeout=20000)
    draft = page.locator("#workshop-task-draft")
    tabs = page.get_by_role("tablist", name="Разделы мастерской").get_by_role("tab")
    dialog = page.get_by_role("dialog", name="Командная палитра")
    query = dialog.get_by_label("Поиск или текст поручения")

    def command(text):
        page.keyboard.press("Control+k")
        expect(query).to_be_focused()
        query.fill(text)

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    expect(tabs).to_have_count(len(TABS))
    for i in range(len(TABS)):
        tabs.nth(i).click()
        command("Поиск")
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
    page.get_by_role("tab", name="Задачи", exact=True).click()
    command("Чем можно озвучить текст?")
    expect(dialog).to_contain_text("Синтезатор")
    expect(dialog).to_contain_text("Сейчас недоступен")
    query.press("Enter")
    expect(page.get_by_label("Поиск инструмента", exact=True)).to_have_value("озвучить текст")
    command("Найди инструменты для удаления фона")
    query.press("Enter")
    expect(button("Показать инструменты для изображений")).to_be_visible()
    command("Покажи, почему остановилась Фабрика")
    expect(dialog).to_contain_text("Пауза по расписанию")
    expect(dialog).to_contain_text("Печать открыток")
    expect(dialog).to_contain_text("Нужен макет")
    expect(dialog).not_to_contain_text("Готовое")
    query.fill("Освободи память для Blender")
    expect(dialog).to_contain_text("Открыть управление памятью")
    expect(dialog).to_contain_text("Профиль «Работаю с графикой»")
    query.fill("Открой Проекты")
    expect(dialog.locator("li").first).to_contain_text("Раздел Мастерской")
    query.fill("Открой Boojum")
    expect(dialog.locator("li").first).to_contain_text("Открыть приложение")
    query.fill("эскиз маяка")
    expect(dialog).to_contain_text("Утверждённый эскиз маяка")
    query.fill("Продолжи вчерашнюю задачу")
    expect(dialog).to_contain_text("Черновик вчерашнего дня")
    query.fill("Покажи изменения Claude за сегодня")
    expect(dialog).to_contain_text("отчёт.md")
    query.fill("Поставь тяжёлую обработку на ночь")
    expect(dialog).to_contain_text("Компьютер свободен")
    page.keyboard.press("Escape")
    assert not stand.saved
    print("Eight tabs, action search, readiness, missing capability, service and dated history passed", flush=True)

    page.get_by_role("tab", name="Задачи", exact=True).click()
    expect(draft).to_be_visible()
    page.locator("#workshop-panel-goals summary", has_text="Последние результаты").click()
    page.locator("#workshop-panel-goals .todayResult summary").filter(has_text="Утверждённый эскиз маяка").click()
    button("references/маяк.png").click()
    image = page.locator(".taskResultMedia img")
    expect(image).to_be_visible()
    assert image.evaluate("img => img.decode().then(() => img.naturalWidth)") == 1
    if media:
        for name, tag in (("demo.wav", "audio"), ("demo.webm", "video")):
            button(name).click()
            element = page.locator(".taskResultMedia " + tag)
            expect(element).to_be_visible()
            page.wait_for_function("tag => document.querySelector('.taskResultMedia ' + tag)?.duration > 0", arg=tag)
            assert element.evaluate("el => !el.error && !el.autoplay")
        expect(page.locator(".taskResultCompare[data-count='3'] figure")).to_have_count(3)
        print("Verified result WAV and WebM metadata decoded with autoplay off, three variants side by side", flush=True)
    page.get_by_text("Что изменено", exact=True).click()
    expect(page.locator(".taskResultChanges")).to_contain_text("references/маяк.png")
    expect(page.locator(".taskResultActions").get_by_role("button", name="Открыть папку", exact=True)).to_be_visible()
    draft.fill("Первая строка")
    page.get_by_text("Условия поручения", exact=True).click()
    page.get_by_label("Критерии приёмки", exact=False).fill("Пункт один\nПункт два")
    page.get_by_label("Ожидаемый результат", exact=True).fill("План работы")
    page.get_by_label("Формат результата", exact=True).fill("Markdown")
    page.locator(".workshopCompose").get_by_role("combobox", name="Кто проверяет").select_option("strong")
    expect(page.locator(".workshopCompose")).to_contain_text("Сейчас: ")
    expect(page.locator(".workshopCompose")).to_contain_text("платные API поручению закрыты")
    page.locator(".workshopCompose").get_by_role("combobox", name="Приоритет").select_option("high")
    page.get_by_label("Когда запускать из очереди").select_option("computer_free")
    future = (datetime.now() + timedelta(days=3)).strftime("%Y-%m-%dT%H:%M")
    page.get_by_label("Срок по местному времени").fill(future)
    page.locator("summary", has_text="Новое поручение").click()
    expect(draft).to_be_hidden()
    command("Продолжение\nВторая строка")
    select = dialog.get_by_label("Проект поручения")
    expect(select.locator("option")).to_have_count(3)
    option = select.locator("option").filter(has_text=re.compile("^Маяк ·"))
    expect(option).to_have_count(1)
    select.select_option(option.get_attribute("value"))
    query.press("Enter")
    expect(draft).to_have_value("Первая строка")
    button("Добавить к черновику").click()
    combined = "Первая строка\n\nПродолжение\nВторая строка"
    expect(draft).to_have_value(combined)
    expect(page.locator(".projectDraft")).to_contain_text("Маяк")
    command("Это отменённая замена")
    query.press("Enter")
    button("Отмена").click()
    expect(draft).to_have_value(combined)
    print("Verified PNG decoded. Hidden composer restored, project chosen, append and cancel preserved text", flush=True)

    upload = page.get_by_label("Файлы поручения")
    upload.set_input_files(dict(name="blocked.cmd", mimeType="text/plain", buffer=b"x"))
    expect(page.locator(".workshopCompose [role=alert]")).to_contain_text("blocked.cmd")
    upload.set_input_files(dict(name="план.md", mimeType="text/markdown", buffer="Идея".encode()))
    materials = page.locator(".taskMaterials")
    expect(materials).to_contain_text("Идея")
    button("Убрать план.md").click()
    expect(materials.locator("li")).to_have_count(0)
    upload.set_input_files(dict(name="план.md", mimeType="text/markdown", buffer="Идея".encode()))
    expect(materials).to_contain_text("Идея")
    (folder / "Данные").mkdir()
    (folder / "Данные" / "пункт.txt").write_text("Три", encoding="utf8")
    page.get_by_label("Папка с материалами").set_input_files(str(folder / "Данные"))
    expect(materials).to_contain_text("Данные/пункт.txt")
    draft.evaluate("""el => {
      const dt = new DataTransfer();
      dt.items.add(new File(["demo"], "drop.csv", {type:"text/csv"}));
      el.dispatchEvent(new DragEvent("drop", {bubbles:true,cancelable:true,dataTransfer:dt}));
    }""")
    expect(materials).to_contain_text("drop.csv")
    draft.evaluate("""(el, data) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(data), c=>c.charCodeAt(0))], "clipboard.png",{type:"image/png"}));
      el.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:dt}));
    }""", PNG)
    expect(materials.locator("img")).to_be_visible()
    page.get_by_text("Ссылки и форматы", exact=True).click()
    page.get_by_label("Ссылки, по одной на строку").fill("https://example.org/brief")
    page.reload()
    expect(page.locator(".opsModeSelect select")).to_be_enabled(timeout=20000)
    expect(draft).to_have_value(combined)
    expect(materials.locator("li")).to_have_count(4)
    expect(materials.locator("img")).to_be_visible()
    expect(materials).to_contain_text("Идея")
    page.get_by_text("Предпросмотр поручения", exact=True).click()
    preview = page.locator(".taskDraftPreview")
    for value in ["Markdown", "Пункт два", "https://example.org/brief", "план.md", "drop.csv"]:
        expect(preview).to_contain_text(value)
    page.get_by_text("Что войдёт в поручение", exact=True).click()
    expect(page.locator(".projectDraft pre")).to_contain_text("Цвет охра")
    for width in (390, 1280, 1366, 1440, 1920):
        page.set_viewport_size({"width": width, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), ("overflow", width)
    assert not stand.saved
    print("File, directory, drop, synthetic clipboard PNG, link, preview, validation, reload and five widths passed", flush=True)
    button("Подготовить к передаче").click()
    expect(page.get_by_role("link", name="Поручение готово к передаче")).to_be_visible(timeout=20000)
    expect(draft).to_have_value("")
    expect(materials.locator("li")).to_have_count(0)
    assert len(stand.saved) == 1
    task_id, submitted = stand.saved[0]
    page.goto(ORIGIN + "/logs")
    command("Черновик с отдельной страницы")
    dialog.get_by_role("button", name=re.compile("^Подготовить поручение")).click()
    expect(draft).to_have_value("Черновик с отдельной страницы", timeout=20000)
    page.goto(ORIGIN + "/logs")
    command("Открой Проекты")
    expect(dialog.locator("li").first).to_contain_text("Раздел Мастерской")
    query.press("Enter")
    expect(page.get_by_role("tab", name="Проекты", exact=True)).to_have_attribute("aria-selected", "true", timeout=20000)
    assert not stand.errors, stand.errors
    print("Palette on a separate page: draft and section carried to the main window", flush=True)
    page.close()
    api.send(action="restart")
    api.send(method="POST", path=ROOT + "owner-session", body={})
    saved = api.send(method="GET", path=ROOT + "tasks/" + task_id, owner=True)["body"]["task"]
    spec = saved["spec"]
    assert saved["state"] == "paused" and saved["attempts"] == [] and spec["dispatch"] == "manual"
    assert spec["projectId"] == submitted["projectId"] and spec["workspace"] == api.fixture["first"]
    assert spec["runWhen"] == "computer_free"
    assert spec["review"]["forceStrong"] is True and not (spec.get("budget") or {}).get("providerCost")
    assert spec["priority"] == 70 and spec["deadline"] == submitted["deadline"]
    assert spec["acceptance"] == ["Пункт один", "Пункт два"] and "Markdown" in spec["expectedResult"]
    prompt = saved["handoff"]["prompts"][0]["text"]
    for what in [combined, "Цвет охра", "Данные/пункт.txt", "Markdown", "https://example.org/brief"]:
        assert what in prompt, what
    assert len(spec["inputs"]) == 5
    for path, item in zip(spec["inputs"][:4], submitted["attachments"]):
        source = Path(path).resolve()
        assert source.is_relative_to(BUILD.resolve()) and source.parent.name == "inputs" and source.parent.parent.name == task_id
        assert source.read_bytes() == base64.b64decode(item["data"])
    retry = api.send(method="POST", path=ROOT + "handoff/prepare", owner=True, body=submitted)
    assert retry["status"] == 200 and retry["body"]["taskId"] == task_id
    print("Queue restart, exact file bytes, deadline, priority, criteria, project, replay and zero dispatches passed", flush=True)


if __name__ == "__main__":
    BUILD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        folder = Path(temp)
        dist = folder / "launcher"
        project["build"](LAUNCHER, dist, ORIGIN)
        api = project["Library"]()
        try:
            api.send(action="add-second")
            api.send(method="POST", path=project["LIB"] + "/add", body={"path":api.fixture["first"]})
            media = shutil.which("ffmpeg")
            if media:
                first = Path(api.fixture["first"]).resolve()
                assert first.is_relative_to(BUILD.resolve())
                for source, file in (("anullsrc=r=8000:cl=mono", "demo.wav"), ("color=c=teal:s=64x48:r=5", "demo.webm")):
                    subprocess.run([media, "-nostdin", "-v", "error", "-f", "lavfi", "-i", source, "-t", "0.4", "-threads", "1",
                                    str(first / file)], check=True, timeout=15)
            api.send(action="command-sample", media=bool(media))
            with sync_playwright() as pw:
                exe = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
                browser = pw.chromium.launch(executable_path=exe, args=["--disable-gpu"])
                try:
                    context = browser.new_context(viewport={"width":1366, "height":800}, service_workers="block")
                    stand = CommandStand(context, dist, api)
                    page = context.new_page()
                    try:
                        check(page, stand, api, folder, media)
                    except Exception:
                        print("Browser errors", stand.errors[:6], flush=True)
                        if not page.is_closed():
                            print("Selected", page.locator('[role="tab"][aria-selected="true"]').all_text_contents(), flush=True)
                            print("Form", page.locator(".workshopCompose").all_inner_texts()[0][-470:] if page.locator(".workshopCompose").count() else "hidden", flush=True)
                        raise
                finally:
                    browser.close()
        finally:
            api.close()
