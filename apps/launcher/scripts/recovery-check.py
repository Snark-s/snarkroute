"""Locks, a live executor, obsolete tasks and repeating failures in the built panel. Synthetic data, no server."""
import importlib.util
import os
import subprocess
import tempfile
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

spec = importlib.util.spec_from_file_location("tasks_panel_check", Path(__file__).with_name("tasks-panel-check.py"))
tasks_panel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tasks_panel)
LAUNCHER, ORIGIN = tasks_panel.LAUNCHER, tasks_panel.ORIGIN
ENTRY = tasks_panel.ENTRY.replace('import { GoalsPanel } from "../src/GoalsPanel";', 'import { WorkshopPerformance } from "../src/WorkshopPerformance";') \
    .replace('<GoalsPanel apiBase={location.origin} secretaryPending={0} />', '<WorkshopPerformance apiBase={location.origin} owner />')
AT, LATER, EDITED = "2026-12-22T08:15:00Z", "2026-12-22T09:15:00Z", "2026-12-22T09:05:00Z"
LOCK = dict(key="workspace:y:\\project", ownerTaskId="t-paused", ownerAgentId="owner", state="suspect", acquiredAt=AT, heartbeatAt=AT,
            owner=dict(title="Черновик анкеты", state="paused"), executor="ended", waiting=[dict(id="t-next", title="Собрать отчёт")],
            recovery="Проверяется раз в минуту. Если поручение больше не нужно, закрой его: блокировка снимется вместе с ним.",
            reconciliation=dict(checkedAt=LATER, reason="Нужно подтвердить остановку всех процессов исполнителя."))
STATS = dict(tasks=3, verified=1, failed=2, attempts=5, retries=2, acceptanceReturns=0, ownerInterventions=0, observedAutomaticRecoveries=0, repeatedFailures=0)


def exercise(page, dist):
    sample, errors, writes, calls = tasks_panel.load_fixture(), [], [], Counter()
    responses = dict(sample["responses"])
    status = responses["status"]
    base = dict(status["tasks"][0], resourceOrigin="agent")
    paused = dict(base, id="t-paused", title="Черновик анкеты", state="paused", archivedAt=None, lastProgress=None)
    running = dict(base, id="t-run", title="Правка кода", state="running", archivedAt=None, executorState="working",
                   lastSignal=dict(at=LATER, text="claude Edit", steps=14, edits=3, editedAt=EDITED), lastProgress=dict(at=AT, kind="tool_result"))
    lost = dict(running, id="t-lost", title="Потерянная связь", state="unknown_outcome", executorState="detached")
    silent = dict(running, id="t-silent", title="Молчит", lastSignal=None, lastProgress=None)
    status.update(tasks=[paused, running, lost, silent], locks=[LOCK], identity=dict(kind="owner", id="owner"))
    responses["advanced-executors"] = dict(executors=[], candidates=[])
    responses["automation-policy"] = dict(policy=status["automationPolicy"])
    report = dict(period="week", overall=STATS, undatedTasks=0, testTasks=1, cancelledTasks=0, byExecutor=[], byModel=[], byKind=[], byProject=[], oldTests=16,
                  failureHistory=dict(totalFailures=15, testFailures=6, undatedFailures=0, failuresWithRetries=1, retries=2, byCause=dict(turn_limit=4, dependency=3, routing=2)),
                  recurring=[dict(cause="quota", sample="Free usage limit reached", attempts=78, tasks=13, firstAt=AT, lastAt=LATER)], **{"from": AT, "to": LATER})
    responses["workshop-performance"] = dict(report=report)

    def serve(route):
        request, path = route.request, urlsplit(route.request.url).path
        key = path.removeprefix("/api/agent-ops/")
        if request.method == "POST" and request.url.startswith(ORIGIN + "/api/agent-ops/"):
            writes.append(key)
            if key == "locks/recheck":
                status["locks"] = []
            if key == "tasks/t-paused/close-obsolete":
                status["tasks"] = [running, lost, silent]
            if key == "tasks/archive-old-tests":
                report["oldTests"] = 0
                return route.fulfill(json=dict(ok=True, archived=["a", "b"]))
            return route.fulfill(json=dict(ok=True))
        if not request.url.startswith(ORIGIN + "/") or request.method != "GET":
            errors.append("Unexpected request " + path)
            return route.abort()
        if path.startswith("/api/agent-ops/"):
            calls[key] += 1
            if key in responses:
                return route.fulfill(json=responses[key])
            errors.append("Unexpected endpoint " + path)
            return route.abort()
        file = (dist / ("index.html" if path in ("/", "/agent-ops") else path.lstrip("/"))).resolve()
        return route.fulfill(path=file) if file.is_relative_to(dist) and file.is_file() else route.fulfill(status=404, body="")

    page.context.route("**/*", serve)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script("localStorage.setItem('snarkroute.ownerSession', 'synthetic-session')")
    page.set_default_timeout(6000)
    page.goto(ORIGIN + "/agent-ops")
    when = lambda at: page.evaluate("at => new Date(at).toLocaleString('ru-RU')", at)
    row = lambda title: page.locator(".opsTask", has=page.get_by_text(title, exact=True))
    live = row("Правка кода").locator(".taskProgress")
    expect(live).to_contain_text(f"Исполнитель запущен · последний отклик {when(LATER)} (claude Edit) · шагов 14 · правок файлов 3, последняя {when(EDITED)}")
    expect(live).to_contain_text("Последнее продвижение · получен результат инструмента · " + when(AT))
    expect(row("Потерянная связь").locator(".taskProgress")).to_contain_text("Процесс жив, но связь с ним потеряна")
    expect(row("Молчит").locator(".taskProgress")).to_contain_text("отклика пока не было")
    expect(row("Молчит").locator(".taskProgress")).to_contain_text("Продвижение пока не подтверждено")
    print("Existence, last answer and progress shown apart", flush=True)
    lock = page.locator(".opsLock")
    for text in ("Папка", "ждёт сверки после сбоя", "Держит: Черновик анкеты", "приостановлена", "Почему не снята: Нужно подтвердить остановку", "Проверено " + when(LATER),
                 "Что дальше: Проверяется раз в минуту", "Ждут её: Собрать отчёт", "Установлена " + when(AT)):
        expect(lock).to_contain_text(text)
    expect(lock.get_by_role("link", name="Собрать отчёт")).to_have_attribute("href", "/agent-ops?task=t-next")
    for width in (390, 1280, 1920):
        page.set_viewport_size({"width": width, "height": 900})
        overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        assert overflow <= 1, (width, overflow)
    page.get_by_role("button", name="Проверить блокировки сейчас").click()
    expect(page.get_by_text("Нет активных резервов ресурсов и блокировок.", exact=True)).to_be_visible()
    assert writes == ["locks/recheck"], writes
    print("Lock: reason, holder, waiting tasks, way out and recheck passed", flush=True)
    expect(row("Правка кода").get_by_role("button", name="Больше не нужно")).to_have_count(0)
    row("Черновик анкеты").get_by_role("button", name="Больше не нужно").click()
    expect(row("Черновик анкеты")).to_have_count(0)
    assert writes[1:] == ["tasks/t-paused/close-obsolete"], writes
    page.goto(ORIGIN + "/")
    page.get_by_text("Эффективность Мастерской", exact=True).click()
    page.get_by_text("Отказы за всю доступную историю · 15", exact=True).click()
    for text in ("Исполнитель упёрся в лимит шагов", "Не принят предыдущий этап", "Маршрутизация"):
        expect(page.get_by_text(text, exact=True)).to_be_visible()
    page.get_by_text("Повторяющиеся сбои · 1", exact=True).click()
    expect(page.locator("li", has_text="78 раз в 13 поручениях")).to_contain_text("Исчерпание квоты")
    expect(page.get_by_text("Free usage limit reached", exact=True)).to_be_hidden()
    expect(page.locator("p", has_text="Старых тестовых поручений: 16")).to_be_visible()
    page.get_by_role("button", name="Убрать в архив").click()
    expect(page.get_by_text("В архиве: 2.", exact=False)).to_be_visible()
    expect(page.get_by_role("button", name="Убрать в архив")).to_have_count(0)
    assert writes[2:] == ["tasks/archive-old-tests"], writes
    assert not errors, errors
    print("Obsolete task, causes, repeating failures and old tests passed", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=LAUNCHER, prefix=".check-recovery-") as tmp:
        folder = Path(tmp)
        (folder / "entry.tsx").write_text(ENTRY, encoding="utf-8")
        (folder / "index.html").write_text('<meta charset="utf-8"><div id="root"></div><script type="module" src="./entry.tsx"></script>', encoding="utf-8")
        subprocess.run(["node", "--input-type=module", "-e", tasks_panel.BUILD, tmp], cwd=LAUNCHER, check=True)
        with sync_playwright() as playwright:
            chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
            browser = playwright.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
            try:
                exercise(browser.new_page(service_workers="block"), folder / "dist")
            finally:
                browser.close()
