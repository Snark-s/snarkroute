"""White Rabbit's page in the real browser: the owner's choice of models, drafts written beside the page, gaps and a new try.
The page is real, the answers of the service are prepared here: no model is asked and nothing of the owner is read."""
import os
import re
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

journey = runpy.run_path(str(Path(__file__).with_name("journey-check.py")))
LAUNCHER, ORIGIN, BUILD = (journey[name] for name in ("LAUNCHER", "ORIGIN", "BUILD"))
ROOT = "/api/agent-ops/white-rabbit"
FAILED, READY = "a" * 16, "b" * 16
OPTIONS = {"codex-subscription": {"models": [{"id": "default", "label": "По умолчанию Codex CLI", "efforts": [], "available": True}]},
           "claude-subscription": {"models": [{"id": "opus", "label": "Opus", "efforts": ["low", "high"], "available": True}, {"id": "sonnet", "label": "Sonnet", "efforts": [], "available": False, "reason": "лимит до 23:00"}]}}

ADVICE = {"state": "asks", "question": "Конкурс или показ?", "advice": "Склоняюсь к «Грозе».", "options": [
    {"kind": "existing_work", "work_id": "tide", "title": "Прилив", "section": "Short", "why": "Подходит темой.", "doubts": "Права не подтверждены."},
    {"kind": "new_concept", "title": "Гроза", "why": "Нужен новый ролик.", "doubts": "Мало времени."}]}


class Service:
    def __init__(self):
        self.choices, self.writing, self.sent, self.lists = {"drafts": None, "triage": None}, [], [], 0
        self.asking = False
        self.items = [
            {"id": FAILED, "title": "Маяк 2027", "status": "draft", "official_url": "https://example.org/a", "folder": "Y:/Заявки/Маяк", "generation": {"state": "failed", "error": "Некорректное поле: form_answers"}},
            {"id": READY, "title": "Прилив 2027", "status": "draft", "official_url": "https://example.org/b", "folder": "Y:/Заявки/Прилив",
             "generation": {"state": "generated", "title": "Камбий", "provider": "chatgpt_subscription", "model": "gpt-test", "files": ["CV — новый.docx"]}}]

    def answer(self, route):
        request, path = route.request, route.request.url.split(ORIGIN)[-1].split("?")[0]
        body = request.post_data_json if request.post_data else None
        if path == ROOT + "/models":
            if request.method == "PUT":
                self.sent.append(body); self.choices[body["role"]] = body["choice"]
                return route.fulfill(json={"ok": True, "choice": body["choice"]})
            return route.fulfill(json={"choices": self.choices, "defaults": {"drafts": {"provider": "claude-subscription", "model": "opus"}, "triage": {"provider": "codex-subscription", "model": "default"}}, "options": OPTIONS})
        if path == ROOT + "/summaries":
            return route.fulfill(json={"summaries": {}})
        if path == ROOT + "/prepare":
            self.sent.append(body); self.writing, self.lists = body["ids"], 0
            return route.fulfill(json={"ok": True, "folders": ["f"], "started": body["ids"]})
        if path in (ROOT + "/consult", ROOT + "/decide"):
            self.sent.append((path.split("/")[-1], body)); self.writing, self.lists = [body["id"]], 0
            item = next(item for item in self.items if item["id"] == body["id"])
            if path.endswith("decide"):
                item["advice"] = {**item["advice"], "state": "decided", "choice": {"title": "Гроза", "text": body.get("text"), "at": "2026-12-22T20:00:00Z"}}
            else:
                self.asking = True
            return route.fulfill(json={"ok": True})
        if path == ROOT:
            self.lists += 1
            if self.writing and self.lists > 2:
                for item in self.items:
                    if item["id"] in self.writing and self.asking:
                        item["advice"], self.asking = ADVICE, False
                    elif item["id"] in self.writing:
                        item["generation"] = {"state": "generated", "title": "Свет маяка", "provider": "claude-subscription", "model": "claude-opus-test", "effort": "high", "gaps": ["Ответы формы: вопросы формы не прочитаны"]}
                self.writing = []
            return route.fulfill(json={"items": self.items, "errors": [], "count": 2, "writing": self.writing, "waiting": []})
        return route.fulfill(status=503, json={"ok": False, "error": "Служба не подключена к стенду"})


if __name__ == "__main__":
    BUILD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp, sync_playwright() as pw:
        dist = Path(temp) / "launcher"
        journey["project"]["build"](LAUNCHER, dist, ORIGIN)
        chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
        browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
        try:
            context, service, errors = browser.new_context(viewport={"width": 1366, "height": 900}, service_workers="block"), Service(), []

            def serve(route):
                url = route.request.url
                if not url.startswith(ORIGIN):
                    return route.abort()
                path = url[len(ORIGIN):].split("?")[0].split("#")[0]
                if path.startswith("/api/"):
                    return service.answer(route)
                file = dist / path.lstrip("/")
                return route.fulfill(path=str(file if path != "/" and file.is_file() else dist / "index.html"))
            context.route("**/*", serve)
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("dialog", lambda dialog: dialog.accept())
            page.goto(ORIGIN + "/white-rabbit")
            panel = page.locator(".rabbitModels")
            expect(panel).to_contain_text("заявки: Claude · Opus; разбор: ChatGPT", timeout=15000)
            panel.locator("summary").click()
            drafts = panel.get_by_role("group", name="Пишет заявки")
            expect(drafts.get_by_role("button", name="Сохранить")).to_be_disabled()
            drafts.get_by_label("Модель").select_option("claude-subscription|opus")
            drafts.get_by_label("Уровень рассуждения").select_option("high")
            drafts.get_by_role("button", name="Сохранить").click()
            expect(panel).to_contain_text("заявки: Claude · Opus · high")
            assert service.sent[-1] == {"role": "drafts", "choice": {"provider": "claude-subscription", "model": "opus", "effort": "high"}}, service.sent
            triage = panel.get_by_role("group", name="Разбирает опенколлы")
            expect(triage.locator("option", has_text="недоступна: лимит до 23:00")).to_have_count(1)
            print("Two roles, live lists, level of reasoning: saved exactly what was chosen", flush=True)

            card = page.locator("article").filter(has_text="Маяк 2027")
            expect(card).to_contain_text("ошибка · Некорректное поле: form_answers")
            expect(card.get_by_role("button", name="Попробовать ещё раз")).to_have_count(0)  # not a word before the owner's answer
            card.get_by_role("button", name="Посоветоваться о работе").click()
            expect(card).to_contain_text("сейчас спрошу тебя")
            assert service.sent[-1] == ("consult", {"id": FAILED}), service.sent[-1]
            expect(card).to_contain_text("Конкурс или показ?", timeout=20000)
            expect(card).to_contain_text("Сомнения: Права не подтверждены.")
            start = card.get_by_role("button", name="Писать заявку")
            expect(start).to_be_disabled()
            if os.environ.get("WORKSHOP_SHOTS"):
                card.scroll_into_view_if_needed(); card.screenshot(path=str(Path(os.environ["WORKSHOP_SHOTS"]) / "rabbit-asks.png"))
            card.get_by_role("radio", name=re.compile("^Гроза")).check()
            card.get_by_label("Другая работа или пожелания").fill("Коротко, до минуты")
            start.click()
            assert service.sent[-1] == ("decide", {"id": FAILED, "option": 1, "text": "Коротко, до минуты"}), service.sent[-1]
            expect(card).to_contain_text("Пишу черновик")
            expect(card).to_contain_text("«Свет маяка» · модель: Claude · claude-opus-test · high", timeout=20000)
            expect(card).to_contain_text("Не хватает: Ответы формы: вопросы формы не прочитаны")
            expect(card).to_contain_text("Твоё решение: «Гроза» · Коротко, до минуты")
            expect(page.locator("article").filter(has_text="Прилив 2027").get_by_role("button", name="Написать заново")).to_have_count(0)
            card.get_by_role("button", name="Написать заново").click()
            expect(card).to_contain_text("Пишу черновик")
            assert service.sent[-1] == {"ids": [FAILED], "rewrite": True}, service.sent[-1]
            for width in (1366, 390):
                page.set_viewport_size({"width": width, "height": 900})
                assert page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth") <= 1, width
                if os.environ.get("WORKSHOP_SHOTS"):
                    page.screenshot(path=str(Path(os.environ["WORKSHOP_SHOTS"]) / f"rabbit-{width}.png"))
            assert not errors, errors
            print("The rabbit asks about the work first and writes after the answer; the model, the gaps and the rewrite are shown", flush=True)
        finally:
            browser.close()
