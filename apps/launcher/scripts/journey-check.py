"""One order from a project to the accepted result, as the owner goes through it. Real browser, real routes, queue, files and
restart; the executor and the reviewing model are plain code of the stand and say so in their names."""
import os
import re
import runpy
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

os.environ["WORKSHOP_JOURNEY"] = "1"
face = runpy.run_path(str(Path(__file__).with_name("face-check.py")))
project, LAUNCHER, ORIGIN, ROOT, HEADER, BUILD, ready = (face[name] for name in ("project", "LAUNCHER", "ORIGIN", "ROOT", "HEADER", "BUILD", "ready"))
SHOTS = os.environ.get("WORKSHOP_SHOTS")


class JourneyStand(face["FaceStand"]):
    def serve(self, route):
        request, url = route.request, urlsplit(route.request.url)
        if request.url.startswith(ORIGIN + ROOT):
            path = url.path + ("?" + url.query if url.query else "")
            payload = request.post_data_json if request.post_data else None
            reply = self.api.send(method=request.method, path=path, owner=request.headers.get(HEADER) == "fixture-owner", body=payload)
            if request.method != "GET":
                self.saved.append((request.method, url.path.removeprefix(ROOT), reply["status"]))
            return route.fulfill(status=reply["status"], json=reply["body"])
        return super().serve(route)


def shot(page, name):
    if SHOTS:
        page.screenshot(path=str(Path(SHOTS) / (name + ".png")))


def journey(page, stand, api):
    page.goto(ORIGIN + "/#projects&owner-code=test-workshop")
    ready(page)
    page.locator(".projectCardButton").filter(has_text=re.compile("^Маяк$")).click()
    expect(page.get_by_role("article", name="Маяк", exact=True)).to_contain_text("Цвет охра", timeout=15000)
    page.keyboard.press("Control+k")
    dialog = page.get_by_role("dialog", name="Командная палитра")
    dialog.get_by_label("Поиск или текст поручения").fill("Напиши сценарий ролика о маяке")
    option = dialog.get_by_label("Проект поручения").locator("option").filter(has_text=re.compile("^Маяк ·"))
    dialog.get_by_label("Проект поручения").select_option(option.get_attribute("value"))
    dialog.get_by_role("button", name=re.compile("^Подготовить поручение")).click()
    draft = page.locator("#workshop-task-draft")
    expect(draft).to_have_value("Напиши сценарий ролика о маяке", timeout=15000)
    page.get_by_text("Условия поручения", exact=True).click()
    page.get_by_label("Критерии приёмки", exact=False).fill("В сценарии есть титры")
    page.get_by_role("button", name="Подготовить к передаче", exact=True).click()
    link = page.get_by_role("link", name="Поручение готово к передаче")
    expect(link).to_be_visible(timeout=20000)
    task_id = re.search(r"task=(t-[0-9a-f-]+)", link.get_attribute("href"))[1]
    task = lambda: api.send(method="GET", path=ROOT + "tasks/" + task_id, owner=True)["body"]["task"]
    assert task()["attempts"] == [] and not api.send(action="received")["received"], "an order must not start by itself"
    print("Project, palette, order with a criterion: prepared, nothing started", flush=True)

    link.click()
    row = page.locator(".opsTask").filter(has_text="Напиши сценарий ролика о маяке")
    if not row.get_by_label("Уточнение к поручению").count():
        opener = row.get_by_role("button", name="Результат и журнал")
        if opener.count():
            opener.click()
    row.get_by_text("Уточнить", exact=True).click()
    row.get_by_label("Уточнение к поручению").fill("Добавь ещё титры в конце")
    row.get_by_role("button", name="Сохранить уточнение").click()
    expect(row).to_contain_text("Уточнение сохранено", timeout=15000)
    assert task()["attempts"] == [] and "титры в конце" in task()["spec"]["goal"]
    print("Clarification saved in the contract, still nothing started", flush=True)

    panel = row.locator(".dispatchPanel")
    if not panel.count():
        row.get_by_role("button", name="Передать исполнителю").click()
    expect(panel.locator(".dispatchPickerButton")).to_contain_text("Стенд: тестовый исполнитель", timeout=15000)
    expect(panel.get_by_label("Модель")).to_have_value("stand-model")
    shot(page, "poruchenie-pered-otpravkoy")
    panel.get_by_role("button", name="Запустить сейчас").click()
    expect(panel).to_contain_text("Запуск отправлен", timeout=15000)
    expect(panel.locator(".taskNow")).to_contain_text(re.compile("Выполняется|В работе|Работает|Проверя", re.I), timeout=15000)
    expect(row.locator(".opsState")).to_contain_text(re.compile("Выполняется|В работе|Работает", re.I), timeout=8000)
    expect(row.locator(".opsState")).to_have_text("Выполнена", timeout=30000)
    received = api.send(action="received")["received"]
    assert len(received) == 1 and "титры в конце" in received[0] and "Цвет охра" in received[0], len(received)
    done = task()
    assert done["state"] == "verified" and done["reviews"][-1]["decision"] == "accept" and done["attempts"][0]["model"] == "stand-model"
    result = Path(api.fixture["first"]) / "docs" / "Сценарий.md"
    where = Path(done["worktree"]["path"]) / "docs" / "Сценарий.md" if done.get("worktree") else result
    assert "## Титры" in where.read_text(encoding="utf8")
    print("Sent once by the owner's button; the executor got the clarification and the project; accepted from the file itself", flush=True)

    page.goto(ORIGIN + "/#today")
    ready(page)
    page.locator("summary", has_text="Последние результаты").click()
    card = page.locator(".todayResult").filter(has_text="Напиши сценарий ролика о маяке")
    expect(card.locator(".todayFresh")).to_be_visible(timeout=15000)
    card.locator("summary").first.click()
    expect(card).to_contain_text("docs/Сценарий.md", timeout=15000)
    shot(page, "poruchenie-rezultat")
    card.locator("summary", has_text="На доработку").click()
    card.get_by_label(re.compile("^Замечания: ")).fill("Нужна ещё озвучка")
    card.get_by_role("button", name="Вернуть на доработку", exact=True).click()
    expect(card).to_have_count(0, timeout=15000)
    assert task()["state"] != "verified" and len(api.send(action="received")["received"]) == 1
    print("Result seen in «Последние результаты», opened, returned with a remark; nothing restarted by itself", flush=True)

    api.send(action="restart")
    api.send(method="POST", path=ROOT + "owner-session", body={})
    page.goto("about:blank")
    page.goto(ORIGIN + "/agent-ops?task=" + task_id)
    row = page.locator(".opsTask").filter(has_text="Напиши сценарий ролика о маяке")
    expect(row).to_be_visible(timeout=20000)
    panel = row.locator(".dispatchPanel")
    if not panel.count():
        row.get_by_role("button", name="Передать исполнителю").click()
    expect(panel.locator(".dispatchPickerButton")).to_contain_text("Стенд: тестовый исполнитель", timeout=15000)
    panel.get_by_role("button", name="Запустить сейчас").click()
    expect(row.locator(".opsState")).to_have_text("Выполнена", timeout=30000)
    received = api.send(action="received")["received"]
    assert len(received) == 2 and "Нужна ещё озвучка" in received[1], [len(item) for item in received]
    text = where.read_text(encoding="utf8")
    assert text.count("## Титры") == 1 and "## Озвучка" in text, text
    final = task()
    assert final["state"] == "verified" and len(final["attempts"]) == 2 and final["ownerReviewHistory"][-1]["note"] == "Нужна ещё озвучка"
    refused = [item for item in stand.saved if item[2] >= 400]
    assert not refused, refused
    print("After a restart of the queue: remark kept, second sending continues the same file, accepted, history complete", flush=True)
    queued_closes(page, stand, api)
    one_press(page, stand, api)


def queued_closes(page, stand, api):
    """Owner, 22.12.2026: a task added to the queue closes its window. A refusal must leave the window with the reason."""
    page.goto(ORIGIN + "/#today")
    ready(page)
    page.locator("#workshop-task-draft").fill("Подобрать музыку к маяку")
    page.get_by_role("button", name="Подготовить к передаче", exact=True).click()
    link = page.get_by_role("link", name="Поручение готово к передаче")
    expect(link).to_be_visible(timeout=20000)
    task_id = re.search(r"task=(t-[0-9a-f-]+)", link.get_attribute("href"))[1]
    page.get_by_role("tab", name="Задачи", exact=True).click()
    window = page.locator("dialog.taskHandoffDialog")
    line = page.locator(".tasksPage").get_by_text("Подобрать музыку к маяку").first.locator("xpath=ancestor::*[.//button][1]")
    line.get_by_role("button").first.click()
    expect(window).to_be_visible()
    expect(window.locator(".dispatchPickerButton")).to_contain_text("Стенд: тестовый исполнитель", timeout=15000)
    address = re.compile(re.escape(task_id) + "/dispatch$")
    page.route(address, lambda route: route.fulfill(status=503, json={"ok": False, "code": "STAND", "error": "Стенд: очередь недоступна"}))
    window.get_by_role("button", name="В очередь", exact=True).click()
    expect(window.get_by_role("alert")).to_be_visible(timeout=10000)
    expect(window).to_be_visible()
    page.unroute(address)
    window.get_by_role("button", name="В очередь", exact=True).click()
    expect(window).to_have_count(0, timeout=10000)
    expect(page.locator(".tasksPage .successBanner")).to_contain_text("Подобрать музыку к маяку. Сохранено в очередь", timeout=5000)
    dispatches = api.send(method="GET", path=ROOT + "tasks/" + task_id + "/handoff", owner=True)["body"]["dispatches"]
    assert len(dispatches) == 1 and dispatches[0]["executor"], dispatches
    size = page.viewport_size
    for width in (1868, 1440, 1280):
        page.set_viewport_size({"width": width, "height": 900})
        boxes = [page.locator(f"[aria-labelledby={name}]").bounding_box() for name in ("tasks-working", "tasks-mine", "tasks-queue")]
        assert len({round(box["y"]) for box in boxes}) == 1 and len({round(box["height"]) for box in boxes}) == 1, (width, boxes)
        assert boxes[0]["x"] + boxes[0]["width"] <= boxes[1]["x"] and boxes[1]["x"] + boxes[1]["width"] <= boxes[2]["x"], (width, boxes)
        shot(page, f"zadachi-{width}")
    page.set_viewport_size(size)
    print("Queued: the task window closes with a notice; a refusal keeps it open", flush=True)


def one_press(page, stand, api):
    """Owner, 25.12.2026: «Подготовить и отправить» next to «Подготовить к передаче». One order, one sending; a refusal keeps the order."""
    prepared = lambda: [item for item in stand.saved if item[1] == "handoff/prepare"]
    handoff = lambda link: api.send(method="GET", path=ROOT + "tasks/" + re.search(r"task=(t-[0-9a-f-]+)", link.get_attribute("href"))[1] + "/handoff", owner=True)["body"]
    page.goto(ORIGIN + "/#today")
    ready(page)
    draft = page.locator("#workshop-task-draft")
    draft.fill("Подобрать шрифт к маяку")
    expect(page.get_by_role("button", name="Подготовить к передаче", exact=True)).to_be_enabled()
    send = page.get_by_role("button", name="Подготовить и отправить", exact=True)
    shot(page, "podgotovit-i-otpravit")
    before = len(prepared())
    send.dblclick()
    link = page.get_by_role("link", name="Поручение в очереди")
    expect(link).to_be_visible(timeout=20000)
    expect(draft).to_have_value("")
    shot(page, "podgotovit-i-otpravit-gotovo")
    dispatches = handoff(link)["dispatches"]
    assert len(prepared()) == before + 1 and len(dispatches) == 1 and dispatches[0]["model"] == "stand-model", (prepared(), dispatches)

    address = re.compile("/dispatch$")
    page.route(address, lambda route: route.fulfill(status=503, json={"ok": False, "code": "STAND", "error": "Стенд: очередь недоступна"}))
    draft.fill("Подобрать цвет к маяку")
    send.click()
    expect(page.locator(".workshopCompose").get_by_role("alert")).to_contain_text("Поручение сохранено, но отправка не подтверждена", timeout=20000)
    assert handoff(page.get_by_role("link", name="Открыть поручение", exact=True).first)["dispatches"] == []
    page.unroute(address)
    print("One press: prepared and queued once, even on a double click; a refusal keeps the prepared order", flush=True)


if __name__ == "__main__":
    BUILD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        dist = Path(temp) / "launcher"
        project["build"](LAUNCHER, dist, ORIGIN)
        api = project["Library"]()
        try:
            api.send(method="POST", path=project["LIB"] + "/add", body={"path": api.fixture["first"]})
            with sync_playwright() as pw:
                chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
                browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
                try:
                    context = browser.new_context(viewport={"width": 1366, "height": 900}, service_workers="block")
                    stand = JourneyStand(context, dist, api)
                    page = context.new_page()
                    page.set_default_timeout(10000)
                    page.on("pageerror", lambda error: stand.errors.append(str(error)))
                    try:
                        journey(page, stand, api)
                        assert not stand.errors, stand.errors
                    except Exception:
                        print("Browser errors", stand.errors[:6], "at", page.url, "writes", stand.saved[-6:], flush=True)
                        page.screenshot(path=str(BUILD / "journey-check.png"), full_page=True)
                        raise
                finally:
                    browser.close()
        finally:
            api.close()
