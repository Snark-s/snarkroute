import json
import os
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

origin = "http://127.0.0.1:4518"
artifacts = Path(os.environ["WORKSHOP_PREVIEW_EVIDENCE"])
artifacts.mkdir(exist_ok=True)
summary = {}
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe"), args=["--disable-gpu"])
    context = browser.new_context(viewport={"width":1280,"height":800})
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
    errors = []
    traffic = Counter()
    def observe(page, label):
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("request", lambda request: traffic.update([(label,urlsplit(request.url).path)]) if "/api/" in request.url else None)

    page = context.new_page()
    observe(page, "first")
    page.goto(origin)
    page.locator("#workshop-task-draft").wait_for(timeout=20000)
    page.get_by_role("tab",name="Секретарь").click()
    page.wait_for_timeout(550)
    assert not [k for k in traffic if "snarkbridge/pending" in k[1] or "owner-questions" in k[1] or "secretary/questions" in k[1]]
    second = context.new_page()
    observe(second, "second")
    second.goto(origin + "/#today")
    page.get_by_role("button",name="Войти как владелец").click()
    page.get_by_text("Мост ничего не ждёт от тебя.",exact=True).wait_for(timeout=15000)
    second.get_by_text("Владелец",exact=True).wait_for(timeout=15000)
    page.get_by_role("tab",name="Сегодня").click()
    page.locator("#workshop-task-draft").fill("Тестовое поручение без запуска исполнителя.")
    page.reload()
    assert page.locator("#workshop-task-draft").input_value() == "Тестовое поручение без запуска исполнителя."
    page.get_by_role("button",name="Подготовить к передаче").click()
    link=page.get_by_role("link",name="Поручение готово к передаче")
    link.wait_for(timeout=15000)
    task_url=link.get_attribute("href")
    assert task_url.startswith(("/agent-ops?task=test-", "/agent-ops?task=t-"))
    page.get_by_role("tab",name="Проекты").click()
    page.get_by_text("Демонстрационный проект",exact=True).first.wait_for(timeout=15000)
    page.screenshot(path=str(artifacts / "projects.png"))
    page.get_by_role("tab",name="Инструменты").click()
    page.get_by_text("Forma",exact=True).first.wait_for(timeout=15000)
    page.screenshot(path=str(artifacts / "tools.png"))
    page.keyboard.press("Control+k")
    page.get_by_role("dialog").wait_for()
    page.screenshot(path=str(artifacts / "command.png"))
    page.keyboard.press("Escape")
    page.get_by_role("dialog").wait_for(state="hidden")
    page.go_back(timeout=15000)
    assert page.get_by_role("tab",name="Проекты").get_attribute("aria-selected") == "true"

    geometry = {}
    for width,height in [(1920,1080),(1440,900),(1366,768),(1280,800),(390,844)]:
        page.set_viewport_size({"width":width,"height":height})
        if width == 390:
            page.get_by_role("button",name="Меню разделов").click()
        for tab in ["Сегодня","Проекты","Задачи","Секретарь","Инструменты","Агенты","Исследования","Система"]:
            if width == 390 and not page.get_by_role("tab",name=tab).is_visible():
                page.get_by_role("button",name="Меню разделов").click()
            page.get_by_role("tab",name=tab).click()
            size = page.evaluate("({viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth})")
            if size["content"] > size["viewport"]:
                geometry.setdefault(f"{width}x{height}", {})[tab] = size
        page.goto(origin + "/#today")
        page.locator("#workshop-task-draft").wait_for()
        if width in (1440,390):
            page.screenshot(path=str(artifacts / f"today-{width}.png"))
    summary["overflows"] = geometry
    summary["task_link"] = task_url

    page.set_viewport_size({"width":1280,"height":800})
    page.route("**/api/agent-ops/status", lambda route: route.abort())
    page.evaluate("window.dispatchEvent(new Event('online'))")
    page.get_by_text("Связь прервана",exact=True).wait_for(timeout=16000)
    page.unroute("**/api/agent-ops/status")
    page.evaluate("window.dispatchEvent(new Event('online'))")
    page.get_by_text("SnarkRoute на связи",exact=True).wait_for(timeout=16000)
    page.evaluate("localStorage.setItem('snarkroute.ownerSession','preview.invalid')")
    second.get_by_role("button",name="Войти как владелец").wait_for(timeout=15000)
    page.get_by_role("button",name="Войти как владелец").wait_for(timeout=15000)
    summary["checked"] = ["anonymous protected reads", "local login", "cross-tab login", "invalidated session", "draft reload", "manual handoff", "catalog", "project registry", "Ctrl+K", "browser back", "outage recovery"]
    page.goto(origin + "/#today")
    page.get_by_text("SnarkRoute на связи",exact=True).wait_for()
    second.close()
    traffic.clear()
    page.wait_for_timeout(60_000)
    summary["single"] = sum(traffic.values())
    second = context.new_page()
    observe(second, "second")
    second.goto(origin + "/#today")
    second.get_by_text("SnarkRoute на связи",exact=True).wait_for()
    summary["visibility"] = [page.evaluate("document.visibilityState"), second.evaluate("document.visibilityState")]
    traffic.clear()
    second.wait_for_timeout(60_000)
    summary["two"] = {label:sum(v for (tab,path),v in traffic.items() if tab == label) for label in ("first","second")}
    summary["page_errors"] = errors
    browser.close()
    (artifacts / "browser-results.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps(summary,ensure_ascii=True),flush=True)
    assert not errors, errors
    assert not geometry, geometry
