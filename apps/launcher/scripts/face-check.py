"""Main interface and «Сегодня»: links, remembered view, every old page, owner's actions on real queue records.

Disposable library and queue, no listening ports, nothing opens on the desktop. Written by hand here:
the «running» order (no executor works on the stand) and the owner's questions.
"""
import os
import re
import runpy
import tempfile
from pathlib import Path
from urllib.parse import quote, urlsplit

from playwright.sync_api import expect, sync_playwright

command = runpy.run_path(str(Path(__file__).with_name("command-check.py")))
project, TABS, LAUNCHER, ORIGIN, ROOT, HEADER, BUILD = (command[name] for name in ("project", "TABS", "LAUNCHER", "ORIGIN", "ROOT", "HEADER", "BUILD"))
IDS = ["secretary", "goals", "research", "tools", "agents", "libraries", "studio", "projects", "system"]
# Every page of the launcher that has its own address. Bookmarks to them must keep working.
PAGES = ["/dk-neuro", "/image-lab", "/snarksculpt", "/logs", "/unreal", "/snarkbrowser", "/desktop-memory", "/agent-ops", "/agent-ops#desktop-memory",
         "/buzha", "/white-rabbit", "/freehand", "/forma", "/unlimited-svg", "/designos", "/wvy", "/anymove", "/ember", "/persona"]
ACTION = re.compile(ROOT + r"tasks/t-[0-9a-f-]+/(?:pause|cancel|owner-review|open-file|open-folder)")


class FaceStand(command["CommandStand"]):
    def __init__(self, context, dist, api):
        super().__init__(context, dist, api)
        self.replies["/api/system/apps"]["apps"] += [
            dict(id=name, name=title, description="Карточка стенда", url="http://127.0.0.1:9/", running=False, icon="brain", accent="violet")
            for name, title in (("tove", "Туве"), ("factory", "Фабрика"), ("persona", "Персона"))]
        self.replies["/api/system/apps"]["apps"].append(dict(id="dance2music", name="Dance2Music", description="Музыка из танца", url="http://127.0.0.1:9/", running=False, controllable=True, icon="music", accent="violet"))

    def serve(self, route):
        request, path = route.request, urlsplit(route.request.url).path
        if request.url.startswith(ORIGIN + "/"):
            if request.method == "POST" and ACTION.fullmatch(path):
                self.saved.append((path, request.post_data_json))
                reply = self.api.send(method="POST", path=path, owner=request.headers.get(HEADER) == "fixture-owner", body=request.post_data_json)
                return route.fulfill(status=reply["status"], json=reply["body"])
            if request.is_navigation_request() and not (self.dist / path.lstrip("/")).is_file():
                return route.fulfill(path=self.dist / "index.html")
            # The background widgets of separate pages have no services on the stand.
            if request.method == "GET" and not path.startswith("/api/") and not (self.dist / path.lstrip("/")).is_file():
                return route.fulfill(status=503, json={"error": "Служба не подключена к стенду"})
        return super().serve(route)


def ready(page):
    expect(page.locator(".opsModeSelect select")).to_be_enabled(timeout=20000)


def selected(page, label):
    expect(page.get_by_role("tab", name=label, exact=True)).to_have_attribute("aria-selected", "true")


def navigation(page, stand):
    tabs = page.get_by_role("tablist", name="Разделы мастерской").get_by_role("tab")
    for index, (label, name) in enumerate(zip(TABS, IDS)):
        tab = tabs.nth(index)
        tab.click()
        assert page.evaluate("location.hash") == "#" + name
        assert tab.get_attribute("title") == label and tab.get_attribute("aria-label") == label
        expect(page.locator("#workshop-panel-" + name)).to_be_visible()
        expect(page.locator("#workshop-panel-" + name + " > *").first).to_be_visible(timeout=10000)
    page.go_back()
    selected(page, TABS[-2])
    tabs.nth(8).focus()
    page.keyboard.press("Home")
    selected(page, TABS[0])
    page.keyboard.press("ArrowLeft")
    selected(page, TABS[-1])
    for label, name in list(zip(TABS, IDS)) + [("Секретарь", "bridge-panel")]:
        page.goto("about:blank")
        page.goto(ORIGIN + "/#" + name)
        selected(page, label)
    page.set_viewport_size({"width": 390, "height": 844})
    for label, name in zip(TABS, IDS):
        page.get_by_role("tab", name=label, exact=True).click()
        expect(page.locator("#workshop-panel-" + name)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), ("overflow", name)
    page.set_viewport_size({"width": 1366, "height": 768})
    print("Ten sections by click, keyboard, Back, direct link and at 390 px; the old Bridge link passed", flush=True)


def old_pages(context, stand):
    for address in PAGES:
        page = context.new_page()
        faults = []
        page.on("pageerror", lambda error: faults.append(str(error)))
        page.goto(ORIGIN + address)
        expect(page.locator("#root > *").first).to_be_visible(timeout=10000)
        page.wait_for_timeout(250)
        assert len(page.locator("body").inner_text().strip()) > 20 and not faults, (address, faults)
        expect(page.get_by_role("tablist", name="Разделы мастерской")).to_have_count(0)
        page.close()
    print(len(PAGES), "separate pages open at their old addresses without a script error", flush=True)


def objects(page, stand, api):
    page.goto(ORIGIN + "/#tools?id=" + quote("tools:voice"))
    page.reload()
    ready(page)
    expect(page.locator("#workshop-panel-tools").get_by_role("heading", name="Синтезатор", exact=True)).to_be_visible()
    page.goto(ORIGIN + "/#tools?id=missing")
    expect(page.locator("#workshop-panel-tools")).to_contain_text("Запись по этой ссылке отсутствует в каталоге.")
    page.get_by_role("tab", name="Проекты", exact=True).click()
    page.locator(".projectCardButton").filter(has_text=re.compile("^Маяк$")).click()
    link = page.url
    assert "#projects?id=" in link, link
    page.goto("about:blank")
    page.goto(link)
    ready(page)
    expect(page.get_by_role("article", name="Маяк", exact=True)).to_contain_text("Поручения и результаты")
    print("Direct links to an instrument, a missing instrument and a project passed", flush=True)


def remembered(page, stand):
    page.goto(ORIGIN + "/#tools")
    find = page.get_by_label("Поиск инструмента", exact=True)
    if not find.count():
        page.get_by_role("button", name=re.compile("Справочник: всё, что умеет Мастерская")).click()
    find.fill("Синтезатор")
    local = page.locator("#workshop-panel-tools").get_by_role("checkbox").first
    was = local.is_checked()
    local.set_checked(not was)
    page.get_by_role("tab", name="Библиотеки", exact=True).click()
    page.reload()
    ready(page)
    page.get_by_role("tab", name="Инструменты", exact=True).click()
    expect(find).to_have_value("Синтезатор")
    assert local.is_checked() is not was
    find.fill("")
    local.set_checked(was)
    page.get_by_role("tab", name="Секретарь", exact=True).click()
    page.get_by_label("Поиск по вопросам").fill("маяк")
    page.get_by_label("Источник", exact=True).select_option("task")
    page.reload()
    ready(page)
    expect(page.get_by_label("Поиск по вопросам")).to_have_value("маяк")
    expect(page.get_by_label("Источник", exact=True)).to_have_value("task")
    page.get_by_label("Поиск по вопросам").fill("")
    page.get_by_label("Источник", exact=True).select_option("")
    print("Filters survive another section and a reload", flush=True)

    page.get_by_role("tab", name="Задачи", exact=True).click()
    page.get_by_text("Новое поручение", exact=True).click()
    page.get_by_text("Условия поручения", exact=True).click()
    page.get_by_role("button", name="Свернуть табло", exact=True).click()
    page.reload()
    expect(page.get_by_role("button", name="Развернуть табло", exact=True)).to_be_visible()
    expect(page.get_by_label("Срок по местному времени")).to_be_visible()
    page.get_by_role("tab", name="Система", exact=True).click()
    page.get_by_role("tab", name="Задачи", exact=True).click()
    expect(page.get_by_label("Срок по местному времени")).to_be_visible()
    page.get_by_role("button", name="Развернуть табло", exact=True).click()
    page.get_by_text("Условия поручения", exact=True).click()
    expect(page.get_by_label("Срок по местному времени")).to_be_hidden()
    page.wait_for_timeout(100)  # the browser reports a closed block a moment later
    page.reload()
    ready(page)
    expect(page.get_by_label("Срок по местному времени")).to_be_hidden()
    print("The board and the blocks of a section stay as they were left, open and closed", flush=True)

    page.get_by_role("tab", name="Система", exact=True).click()
    page.wait_for_timeout(600)
    room = page.evaluate("document.documentElement.scrollHeight - innerHeight")
    assert room > 300, room
    page.mouse.wheel(0, 260)
    page.wait_for_timeout(400)
    place = page.evaluate("Math.round(scrollY)")
    assert place > 100, place
    page.get_by_role("tab", name="Студия", exact=True).click()
    page.wait_for_timeout(300)
    page.get_by_role("tab", name="Система", exact=True).click()
    page.wait_for_function("place => Math.abs(scrollY - place) <= 2", arg=place)
    page.reload()
    page.wait_for_function("place => Math.abs(scrollY - place) <= 2", arg=place, timeout=6000)
    page.mouse.wheel(0, -9000)
    page.wait_for_function("scrollY === 0")
    page.wait_for_timeout(700)
    assert page.evaluate("scrollY") == 0
    print("Scroll position returns after another section and a reload, and never fights the wheel", flush=True)


def arrows(page):
    bare = []
    for label, name in zip(TABS, IDS):
        page.get_by_role("tab", name=label, exact=True).click()
        page.wait_for_timeout(250)
        bare += page.locator("#workshop-panel-" + name + " summary").evaluate_all("""items => items.filter(item => {
          const style = getComputedStyle(item);
          const marker = style.display === 'list-item' && style.listStyleType !== 'none';
          const drawn = ['::before', '::after'].some(part => !['none', 'normal', '""'].includes(getComputedStyle(item, part).content));
          return item.offsetParent && !marker && !drawn && !item.querySelector('svg');
        }).map(item => item.textContent.slice(0, 60))""")
    assert not bare, bare
    print("Every visible block that opens shows an arrow", flush=True)


def start_section(context, page):
    page.get_by_role("tab", name="Студия", exact=True).click()
    # The owner, 24.12.2026: Dance2Music lives here; its built-in sign is drawn, not requested as a file.
    dance = page.locator("#workshop-panel-studio .appCard", has_text="Dance2Music")
    expect(dance.locator(".appIcon svg")).to_be_visible()
    expect(dance.locator("img")).to_have_count(0)
    expect(page.locator("#workshop-panel-tools .appCard", has_text="Dance2Music")).to_have_count(0)
    dance.scroll_into_view_if_needed()
    page.wait_for_timeout(500)
    page.screenshot(path=str(command["BUILD"] / "studio-tab.png"))
    for address, name in (("/", "Задачи"), ("/#today", "Задачи"), ("/#system", "Система")):
        other = context.new_page()
        other.goto(ORIGIN + address)
        selected(other, name)
        expect(other.get_by_role("tab", name="Сегодня", exact=True)).to_have_count(0)
        other.close()
    print("The Workshop opens with the tasks; an old link to «Сегодня» leads there, a link to a section wins", flush=True)


def today(page, stand, api):
    ids = api.send(action="today-sample")
    assert ids["state"] == "verified", ids
    page.goto("about:blank")
    page.goto(ORIGIN + "/#today")
    ready(page)
    panel = page.locator("#workshop-panel-goals")
    task = lambda key: api.send(method="GET", path=ROOT + "tasks/" + ids[key], owner=True)["body"]["task"]
    panel.locator("summary", has_text="Последние результаты · новых 2").click()
    result = panel.locator(".todayResult")
    expect(panel).to_contain_text("Только непросмотренные (2)")
    expect(result.locator(".todayFresh")).to_have_count(2)
    row = result.filter(has_text="Смета маяка")
    row.locator("summary").first.click()
    expect(row).to_contain_text("Смета готова")
    row.get_by_text("Открыть документ в своей программе (1)").click()
    expect(row.get_by_role("button", name="Открыть docs/запуск.cmd")).to_have_count(0)
    row.get_by_role("button", name="Открыть docs/Смета, итог.md").click()
    expect(row).to_contain_text("Открыто: docs/Смета, итог.md")
    shown = api.send(action="opened")["opened"]
    assert len(shown) == 1 and shown[0].endswith("Смета, итог.md"), shown
    expect(row.locator(".todayFresh")).to_have_count(0, timeout=10000)
    expect(row.get_by_role("link", name="Открыть поручение")).to_have_attribute("href", "/agent-ops?task=" + ids["result"])
    panel.get_by_label(re.compile("Только непросмотренные")).check()
    expect(result).to_have_count(1)
    panel.get_by_label(re.compile("Только непросмотренные")).uncheck()
    expect(result).to_have_count(2)
    row.locator("summary").first.click()
    row.locator("summary", has_text="На доработку").click()
    row.get_by_label("Замечания: Смета маяка").fill("Добавь налог")
    row.get_by_role("button", name="Вернуть на доработку", exact=True).click()
    expect(result.filter(has_text="Смета маяка")).to_have_count(0)
    back = task("result")
    assert back["state"] != "verified" and back["ownerReviewHistory"][-1]["note"] == "Добавь налог", back["state"]
    print("Unseen results, a document opened by its own program, a link to the order and rework on a real accepted result passed", flush=True)

    draft = page.locator("#workshop-task-draft")
    draft.fill("Проверить свет маяка\nНочью и днём")
    page.get_by_role("button", name="Подготовить к передаче", exact=True).click()
    expect(page.get_by_role("link", name="Поручение готово к передаче")).to_be_visible(timeout=20000)
    page.reload()
    ready(page)
    page.get_by_text("Прежние поручения (1)", exact=True).click()
    history = page.locator(".taskSentOrders li")
    expect(history.get_by_role("link")).to_have_attribute("href", re.compile(r"^/agent-ops\?task=t-"))
    draft.fill("Другой текст")
    history.get_by_role("button").click()
    page.get_by_role("button", name="Отмена", exact=True).click()
    expect(draft).to_have_value("Другой текст")
    draft.fill("")
    history.get_by_role("button").click()
    expect(draft).to_have_value("Проверить свет маяка\nНочью и днём")
    draft.fill("")
    print("History of orders: link to the task, the text returns to the form, a draft is never lost", flush=True)


def attention(page, stand, first):
    # The answers of the queue have this shape; the questions themselves are written by hand.
    stand.replies[ROOT + "owner-questions"] = dict(goalQuestions=[], grantRequests=[], activeGrants=[], questions=[
        dict(id="t-20261222-aaaaaaaa", title="Цвет титров", reason="Какой цвет выбрать?", ownerReason="owner_choice", projectId=first, agentId="claude",
             updatedAt="2026-12-22T10:00:00.000Z", nextStep="После ответа титры соберутся заново.")])
    page.reload()
    ready(page)
    expect(page.locator(".secretaryTabCount")).to_have_text(re.compile("^[1-9]"), timeout=15000)
    stand.replies[ROOT + "owner-questions"] = dict(goalQuestions=[], grantRequests=[], activeGrants=[], questions=[])
    print("The number on the Secretary's tab appears with a question", flush=True)


if __name__ == "__main__":
    BUILD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        dist = Path(temp) / "launcher"
        project["build"](LAUNCHER, dist, ORIGIN)
        api = project["Library"]()
        try:
            api.send(action="add-second")
            library = api.send(method="POST", path=project["LIB"] + "/add", body={"path": api.fixture["first"]})
            first = next(item["id"] for item in api.send(method="GET", path=project["LIB"])["body"]["projects"] if item["path"] == api.fixture["first"])
            with sync_playwright() as pw:
                chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
                browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
                try:
                    context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
                    stand = FaceStand(context, dist, api)
                    page = context.new_page()
                    page.set_default_timeout(8000)
                    page.on("pageerror", lambda error: stand.errors.append(str(error)))
                    page.goto(ORIGIN + "/#today&owner-code=test-workshop")
                    ready(page)
                    try:
                        navigation(page, stand)
                        objects(page, stand, api)
                        remembered(page, stand)
                        arrows(page)
                        start_section(context, page)
                        today(page, stand, api)
                        attention(page, stand, first)
                        assert not stand.errors, stand.errors
                        old_pages(context, stand)
                    except Exception:
                        print("Browser errors", stand.errors[:6], "at", page.url, flush=True)
                        page.screenshot(path=str(BUILD / "face-check.png"))
                        raise
                finally:
                    browser.close()
        finally:
            api.close()
