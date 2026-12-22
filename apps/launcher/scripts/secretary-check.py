"""Stage D. Real launcher and temporary Fastify queue, stubbed sheet and bridge, no network."""
import os
import runpy
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlsplit
from playwright.sync_api import expect, sync_playwright

pr = runpy.run_path(str(Path(__file__).with_name("project-context-check.py")))
base, app, origin, prefix = (pr[k] for k in ("base", "LAUNCHER", "ORIGIN", "ROOT"))
sheet = "/api/system/secretary/questions"
bridge = "/api/system/snarkbridge/pending"
agents = prefix + "owner-questions"
discussion = prefix + "secretary/discussions"


class Queue(pr["Library"]):
    def __init__(self):
        self.node = subprocess.Popen(["node", "--import", "tsx", "scripts/workshop-secretary-fixture.ts"],
                                     cwd=app.parent / "server", stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, encoding="utf8")
        self.fixture = self.read()


class Stand(base["Stand"]):
    def __init__(self, context, dist, queue):
        self.queue = queue
        self.outage = {}
        self.writes = []
        self.forbid_dialogue = False
        super().__init__(context, dist, {"owner": {"automationPolicy": {}}})
        row = dict(agent="Верстальщик", date="14.12", suggestions="", answer="", closed=False, note="")
        self.replies[sheet] = dict(checkedAt=base["now"](), pending=2, questions=[
            dict(row, id="4", question="Выбрать бумагу?", note=queue.fixture["ids"][0]),
            dict(row, id="5", question="Срочно согласовать срок"),
            dict(row, id="6", question="Закрытый вопрос", closed=True),
            dict(row, id="7", question="Старый вопрос", answer="Готово")])
        operation = dict(digest="ac" * 32, reason="Проверить экспорт", operation="export",
                         client="Пример", at=base["now"](), summary="Тестовое разрешение")
        self.replies[bridge] = dict(pending=[operation, operation])

    def serve(self, route):
        request = route.request
        uri = urlsplit(request.url)
        path = uri.path
        if not request.url.startswith(origin + "/"):
            return super().serve(route)
        if path.startswith(discussion + "/") and self.forbid_dialogue:
            return route.fulfill(status=403, json={"error": "Просмотр обсуждения запрещён"})
        if path in self.outage and request.method == "GET":
            return route.fulfill(status=self.outage[path], json={"error": "Нет доступа к источнику"})
        if path in [base["STATUS"], agents, prefix + "secretary", discussion] or path.startswith(discussion + "/"):
            if request.method != "GET":
                self.writes.append(path.rsplit("/", 1)[1])
                key = unquote(path[len(discussion) + 1:])
                if not (key.startswith("goal:") and self.writes[-1] in ["messages", "decision"] or key.startswith("bridge:") and self.writes[-1] == "messages" or key.startswith("task:") and self.writes[-1] == "decision"):
                    self.errors.append("Unexpected write " + path)
                    return route.abort()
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
    page.set_default_timeout(9000)
    page.on("pageerror", lambda err: stand.errors.append(str(err)))
    page.goto(origin + "/#today&owner-code=test-workshop")
    badge = page.locator(".secretaryTabCount")
    expect(badge).to_have_text("6", timeout=18000)
    expect(page.locator(".opsAttention[href='#secretary']")).to_contain_text("6")
    today = page.locator(".attentionToday")
    expect(today).to_contain_text("Открыть Секретаря (6)")
    expect(today.locator("article")).to_have_count(3)
    calendar = today.locator("article").filter(has_text="Календарь")
    expect(calendar).to_contain_text("Выбрать даты?")
    expect(calendar).to_contain_text("После ответа задача вернётся в очередь.")
    expect(calendar.locator("a[href^='/agent-ops']")).to_have_attribute("href", "/agent-ops?task=" + queue.fixture["ids"][2])
    assert all(stand.calls[p] == 1 for p in [agents, sheet, bridge]), stand.calls
    today.locator("article").filter(has_text="Календарь").get_by_text("Обсудить").click()
    panel = page.locator(".attentionBoard")
    expect(panel.locator(".ownerQuestions .decisionDialogue")).to_have_count(1)
    expect(panel.locator(".attentionFocus")).to_contain_text("Календарь")
    back = panel.get_by_text("← К списку вопросов")
    back.click()
    cards = panel.locator(".attentionCard")
    expect(cards).to_have_count(6)
    expect(cards.filter(has_text="Ожидание GPU")).to_have_count(0)
    expect(panel.locator(".urgent .attentionCard")).to_have_count(1)
    expect(panel.locator(".technical .attentionCard")).to_have_count(1)
    expect(panel.locator(".attentionReports")).to_contain_text("Утренняя сводка")
    expect(panel.locator(".attentionReports")).to_contain_text("Вечерняя сводка")
    expect(panel.locator(".decisionDialogue")).to_have_count(0)
    paper = cards.filter(has_text="Тираж")
    expect(paper).to_have_count(1)
    expect(paper).to_contain_text("Задачи + Реестр")
    expect(paper.locator("a[href^='/agent-ops']")).to_have_attribute("href", "/agent-ops?task=" + queue.fixture["ids"][0])
    expect(paper.locator("a[href^='#projects']")).to_have_attribute("href", "#projects?id=book")
    for width in (390, 1280, 1366, 1440, 1920):
        page.set_viewport_size({"width": width, "height": 900})
        page.wait_for_timeout(100)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    page.set_viewport_size({"width": 1366, "height": 768})
    print("Single read per source, six distinct items, direct discussion, links, digests and five widths passed", flush=True)
    # A merged card must disclose both destinations. Opening it must never issue a write.
    stand.forbid_dialogue = True
    paper.get_by_text("Обсудить").click()
    expect(panel.locator(".decisionDialogue")).to_contain_text("Просмотр обсуждения запрещён")
    expect(panel.locator(".decisionDialogue textarea")).to_have_count(0)
    stand.forbid_dialogue = False
    panel.get_by_text("Повторить загрузку обсуждения").click()
    expect(panel.locator(".decisionDialogue textarea")).to_have_count(1)
    expect(panel.locator(".attentionFocus")).to_contain_text("Реестр · 4")
    expect(panel.locator(".ownerQuestions")).to_contain_text("Вопросы агентов")
    back.click()
    search = panel.get_by_label("Поиск по вопросам")
    search.fill("бумагу")
    expect(cards).to_have_count(1)
    search.fill("")
    panel.get_by_label("Источник", exact=True).select_option("bridge")
    expect(cards).to_have_count(1)
    cards.get_by_text("Проверить запрос").click()
    expect(panel.get_by_text("Одобрить один раз")).to_have_count(1)
    request = panel.locator(".bridgePanel .decisionDialogue")
    expect(request).to_contain_text("Разрешение даёт только кнопка в карточке запроса")
    expect(request.get_by_role("tab", name="Решение", exact=True)).to_have_count(0)
    expect(request.get_by_role("button", name="Реши сама")).to_have_count(0)
    request.get_by_label("Сообщение Секретарю").fill("Чем я рискую?")
    request.get_by_role("button", name="Отправить сообщение").click()
    expect(request.get_by_role("tab", name="Обсуждение (1)")).to_be_visible()
    assert stand.writes == ["messages"] and queue.send(action="same-state")["bridge"] == [dict(messages=1, decided=False)]
    stand.writes.clear()
    back.click()
    panel.get_by_label("Источник", exact=True).select_option("")
    panel.get_by_text("Отложить вопросы задач на час (2)").click()
    expect(cards).to_have_count(4)
    expect(badge).to_have_text("6")
    page.reload()
    expect(cards).to_have_count(4)
    panel.get_by_label("Показать", exact=True).select_option("deferred")
    expect(cards).to_have_count(2)
    cards.first.get_by_text("Вернуть сейчас").click()
    expect(cards).to_have_count(1)
    panel.get_by_label("Показать", exact=True).select_option("active")
    expect(cards).to_have_count(5)
    assert not stand.writes
    refresh = panel.get_by_text("Обновить источники")
    registry = stand.replies[sheet]
    registry["questions"].append(dict(registry["questions"][0], closed=True))
    refresh.click()
    expect(panel.locator(".attentionWarning")).to_contain_text("проверь номер вопроса 4")
    expect(badge).to_have_text("—")
    expect(panel.locator(".attentionCard", has_text="Тираж")).not_to_contain_text("Реестр")
    registry["questions"].pop()
    refresh.click()
    expect(badge).to_have_text("6")
    for path, code in [(sheet, 503), (bridge, 503), (agents, 503), (agents, 403)]:
        stand.outage[path] = code
        refresh.click()
        expect(badge).to_have_text("—")
        expect(panel.locator("[data-attention-count]")).to_have_text("—")
        expect(panel.locator(".attentionWarning")).to_contain_text("Итог пока неизвестен")
        if path == agents:
            expect(cards.filter(has_text="Палитра макета")).to_have_count(0)
        else:
            expect(cards.filter(has_text="Палитра макета")).to_have_count(1)
        stand.outage.clear()
        refresh.click()
        expect(badge).to_have_text("6")
        expect(cards).to_have_count(5)
    print("Search, filter, bridge, batch deferral, reload, return, 503 on each source, 403 and recovery passed", flush=True)
    cards.filter(has_text="Палитра макета").get_by_text("Обсудить").click()
    dialog = panel.locator(".ownerQuestions .decisionDialogue")
    dialog.get_by_label("Сообщение Секретарю").fill("Поясни оттенок охры")
    dialog.get_by_role("button", name="Отправить сообщение").click()
    expect(dialog.get_by_role("tab", name="Обсуждение (1)")).to_be_visible()
    state = queue.send(action="restart")
    assert state["open"] and not state["answers"] and any(r["messages"] == 1 for r in state["history"]), state
    page.reload()
    expect(dialog.get_by_role("tab", name="Обсуждение (1)")).to_be_visible()
    dialog.get_by_role("tab", name="Решение", exact=True).click()
    dialog.get_by_label("Окончательный ответ").fill("Берём охру")
    dialog.get_by_role("button", name="Принять решение").click()
    expect(badge).to_have_text("5")
    expect(panel.locator(".attentionFocus")).to_contain_text("больше нет")
    state = queue.send(action="restart")
    assert not state["open"] and state["answers"] == 1 and any(r["decided"] for r in state["history"]), state
    back.click()
    panel.get_by_text("Сохранённые обсуждения и решения").click()
    panel.get_by_label("Поиск в обсуждениях").fill("оттенок")
    panel.get_by_text("Найти в истории").click()
    panel.locator("summary", has_text="Выбрать цвет?").click()
    history = panel.locator(".secretaryArchive .decisionDialogue")
    history.get_by_role("tab", name="Решение", exact=True).click()
    expect(history).to_contain_text("Берём охру")
    expect(history.locator("textarea")).to_have_count(0)
    stand.outage[agents] = 401
    refresh.click()
    expect(page.get_by_role("button", name="Войти как владелец")).to_be_visible()
    expect(panel).to_have_count(0)
    expect(badge).to_have_count(0)
    stand.outage.clear()
    page.goto(origin + "/?return=1#secretary&owner-code=test-workshop")
    expect(badge).to_have_text("5")
    expect(panel.locator(".attentionCard")).to_have_count(4)
    print("Ambiguous sheet number blocked, 401 cleared private data, login and fresh count restored", flush=True)
    assert stand.writes == ["messages", "decision"] and not stand.errors, (stand.writes, stand.errors)
    queue.send(action="same")
    refresh.click()
    expect(badge).to_have_text("7")
    same = panel.locator(".attentionSame")
    expect(same).to_contain_text("Один и тот же вопрос · 2")
    expect(same.get_by_role("button")).to_be_disabled()
    same.get_by_label("Общий ответ").fill("Да, на дизайнерской")
    same.get_by_label("Буклет").uncheck()
    expect(same.get_by_role("button")).to_have_text("Ответить на выбранные (1)")
    same.get_by_label("Буклет").check()
    same.get_by_role("button", name="Ответить на выбранные (2)").click()
    expect(badge).to_have_text("5")
    expect(same).to_have_count(0)
    answered = queue.send(action="same-state")["tasks"]
    assert [row["answers"] for row in answered] == [1, 1] and all(row["attempts"] == 0 and row["state"] != "blocked" for row in answered), answered
    assert stand.writes == ["messages", "decision", "decision", "decision"] and not stand.errors, (stand.writes, stand.errors)
    print("Bridge request discussed without a grant, one answer recorded for two identical questions", flush=True)
    print("Separate message and decision, two queue restarts, single receipt, read-only history search and zero dispatches passed", flush=True)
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
