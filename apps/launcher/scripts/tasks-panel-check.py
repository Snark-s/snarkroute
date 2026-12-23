"""Exercise the real Tasks panel against synthetic responses. No server or owner account needed."""
import json
import os
import re
import subprocess
import tempfile
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

LAUNCHER = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1:4518"
ENTRY = """
import React from "react";
import { createRoot } from "react-dom/client";
import "../src/workshopDesk.css";
import "../src/styles.css";
import { GoalsPanel } from "../src/GoalsPanel";
import { AgentOpsPage } from "../src/AgentOpsPanel";
createRoot(document.querySelector("#root")).render(
  <React.StrictMode>{location.pathname === "/agent-ops"
    ? <AgentOpsPage apiBase={location.origin} />
    : <GoalsPanel apiBase={location.origin} secretaryPending={0} />}</React.StrictMode>
);
"""
BUILD = """
import { build } from "vite";
import react from "@vitejs/plugin-react";
await build({ root: process.argv[1], configFile: false, plugins: [react()], logLevel: "error",
  publicDir: false, build: { minify: false } });
"""
AT = "2026-12-14T08:15:00Z"


def load_fixture():
    result = subprocess.run(["node", "--import", "tsx", "scripts/workshop-task-fixture.ts"],
                            cwd=LAUNCHER.parent / "server", stdout=subprocess.PIPE, check=True)
    return json.loads(next(line.removeprefix("TASKS_FIXTURE=") for line in
                           result.stdout.decode("utf-8").splitlines() if line.startswith("TASKS_FIXTURE=")))


def exercise(page, dist):
    calls, errors, pending = Counter(), [], []
    task = dict(id="t-one", title="Контроль очереди", agentId="owner", state="running",
                updatedAt=AT, spec={}, lastProgress=dict(kind="work_saved", at=AT))
    registry = dict(items=[], sources={})
    responses = {
        "status": dict(identity=dict(kind="owner"), queue=dict(counts={})),
        "goals": dict(goals=[]),
        "tasks": dict(tasks=[task], total=1, revision="a"),
        "owner-questions": dict(questions=[]),
        "secretary": dict(reports=[dict(id="report", text="Контроль отчёта", at=AT)]),
        "schedules": dict(jobs=[dict(id="owner.fixture", title="Контроль расписания", owner="owner",
                                     cadence="daily", runs=0, failures=0)]),
        "secretary/telegram": dict(configured=False),
        "registry": registry,
    }
    failing, forbidden, writes = set(), set(), []

    def serve(route):
        path = urlsplit(route.request.url).path
        if route.request.method == "POST" and path.endswith(("/budget", "/owner-review", "/clarify", "/open-file")) and route.request.url.startswith(ORIGIN + "/"):
            writes.append((path.rsplit("/", 1)[1], route.request.post_data_json))
            return route.fulfill(json={"ok": True})
        if route.request.method == "POST" and route.request.url == ORIGIN + "/api/agent-ops/secretary/telegram":
            responses["secretary/telegram"].update(route.request.post_data_json)
            return route.fulfill(json=dict(ok=True, telegram=responses["secretary/telegram"]))
        if not route.request.url.startswith(ORIGIN + "/") or route.request.method != "GET":
            errors.append("Unexpected request " + path)
            return route.abort()
        if path.startswith("/api/agent-ops/"):
            key = path.removeprefix("/api/agent-ops/")
            calls[key] += 1
            if key == "registry" and calls[key] == 1:
                pending.append(route)
                return
            if key in forbidden:
                return route.fulfill(status=403, json={"error": "Доступ закрыт"})
            if key in failing:
                return route.fulfill(status=503, json={"error": "Временный отказ"})
            if key in responses:
                return route.fulfill(json=responses[key])
            errors.append("Unexpected endpoint " + path)
            return route.abort()
        if path == "/agent-ops":
            path = "/"
        file = (dist / (path.lstrip("/") or "index.html")).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return route.fulfill(path=file)
        return route.fulfill(status=404, body="")

    page.context.route("**/*", serve)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script("localStorage.setItem('snarkroute.ownerSession', 'synthetic-session')")
    page.set_default_timeout(6000)
    page.goto(ORIGIN)
    page.locator("#tasks-working").wait_for()
    expect(page.get_by_text(task["title"], exact=True)).to_be_visible()
    # The task response was delivered, but the registry is deliberately still pending.
    print("Before registry", dict(calls), errors, flush=True)
    assert pending and calls["tasks"] == 1
    expect(page.locator(".taskProgress")).to_contain_text("изменены файлы")
    assert page.locator("#tasks-mine small").inner_text() == "—"
    pending.pop().fulfill(json=registry)
    page.locator("#tasks-mine small", has_text="0").wait_for()
    assert not errors, errors
    print("Tasks visible while waiting for registry", flush=True)
    refresh = page.get_by_role("button", name="Обновить", exact=True).first
    failing.update({"registry", "schedules", "secretary"})
    task["title"] = "Новое поручение"
    refresh.click()
    page.get_by_text(task["title"], exact=True).wait_for()
    page.get_by_text("Контроль расписания", exact=True).wait_for(state="attached")
    page.get_by_text("Контроль отчёта", exact=True).wait_for(state="attached")
    page.get_by_text("Внешний реестр задач", exact=True).wait_for()
    assert page.locator("#tasks-mine small").inner_text() == "—"
    stale = page.locator(".workshopDataNotice").filter(has_text="Последнее обновление")
    expect(stale).to_have_count(3)
    failing.clear()
    refresh.click()
    page.locator("#tasks-mine small", has_text="0").wait_for()
    expect(stale).to_have_count(0)
    failing.add("tasks")
    refresh.click()
    expect(stale).to_have_count(1)
    expect(page.locator(".taskLine").get_by_role("button", name="Отменить", exact=True)).to_be_disabled()
    assert page.get_by_text(task["title"], exact=True).is_visible()
    assert page.locator("#tasks-mine small").inner_text() == "—"
    failing.clear()
    refresh.click()
    page.locator("#tasks-mine small", has_text="0").wait_for()
    assert not errors, errors
    print("Independent updates, partial outage and recovery passed", dict(calls), flush=True)
    # The owner chose Opus after Luna: the waiting choice comes first, and the bot can be told to keep silent.
    task.update(state="paused", spec=dict(dispatch="manual"), attempts=[dict(n=1, executor="codex_cli", model="gpt-5.6-luna", outcome="succeeded")],
                handoff=dict(dispatches=[dict(id="d", executor="claude_code", model="opus", state="scheduled", auto=True, requestedAt=AT)]),
                view=dict(status="queued", label="В очереди", stage="Доработка ждёт запуска", reason="Ждёт лимита Claude", next="", needsOwner=False))
    responses["secretary/telegram"] = dict(ok=True, telegram=dict(configured=True, paired=True, botName="fixture_bot", minIntervalMinutes=15, quiet=False), configured=True, paired=True, botName="fixture_bot", minIntervalMinutes=15, quiet=False)
    page.reload()
    evidence = page.locator("article", has_text=task["title"]).first
    expect(evidence).to_contain_text("Claude · opus")
    expect(evidence).not_to_contain_text(re.compile("luna", re.I))
    page.locator("summary", has_text=re.compile("^Служебное")).click()
    page.locator("summary", has_text=re.compile("^Бот Секретаря в Telegram")).first.click()
    bot = page.locator("summary", has_text="@fixture_bot подключён")
    bot.evaluate("""e => { for (; e; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true; }""")
    silence = page.get_by_label("Не писать мне", exact=False)
    expect(silence).not_to_be_checked()
    silence.click()
    expect(page.locator("summary", has_text="@fixture_bot молчит")).to_be_visible()
    expect(silence).to_be_checked()
    if os.environ.get("WORKSHOP_SHOTS"):
        silence.scroll_into_view_if_needed()
        page.screenshot(path=str(Path(os.environ["WORKSHOP_SHOTS"]) / "telegram-quiet.png"))
        evidence.scroll_into_view_if_needed()
        page.screenshot(path=str(Path(os.environ["WORKSHOP_SHOTS"]) / "task-chosen.png"))
    assert not errors, errors
    print("Queue names the chosen model, silent bot passed", flush=True)
    for key in ("attempts", "handoff", "view"):
        task.pop(key)
    task.update(state="running", spec={})
    responses["secretary/telegram"] = dict(configured=False)
    refresh.click()
    widths = (390, 1280, 1366, 1440, 1920)
    for width in widths:
        page.set_viewport_size({"width": width, "height": 900})
        overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        assert overflow <= 1, (width, overflow)
    print("No horizontal overflow", widths, flush=True)
    # A projection can be stale even though the registry itself responds successfully.
    registry["sources"]["tove"] = dict(label="Шорёк", ok=False, lastSuccessAt=AT)
    registry["items"].append(dict(system="tove", externalId="obstacle:one", title="Контроль вопроса",
                                  state="needs_owner", updatedAt=AT))
    refresh.click()
    reply = page.get_by_placeholder("Ответ Шорьку")
    expect(reply).to_be_disabled()
    expect(page.get_by_text("Шорёк · данные могут быть устаревшими", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Снять", exact=True)).to_be_disabled()
    registry["sources"]["tove"]["ok"] = True
    refresh.click()
    expect(reply).to_be_enabled()
    await_count = page.locator("#tasks-mine small")
    expect(await_count).to_have_text("1")
    forbidden.update({"tasks", "registry", "schedules", "secretary"})
    refresh.click()
    expect(page.locator(".workshopDataNotice", has_text="дополнительные права")).to_have_count(4)
    expect(page.get_by_text(task["title"], exact=True)).to_have_count(0)
    expect(page.get_by_text("Контроль расписания", exact=True)).to_have_count(0)
    expect(page.get_by_text("Контроль отчёта", exact=True)).to_have_count(0)
    expect(reply).to_have_count(0)
    expect(page.locator(".usageCard")).to_have_count(0)
    expect(await_count).to_have_text("—")
    assert not errors, errors
    print("Per-source controls and forbidden snapshots passed", flush=True)
    # Now use real route responses from a temporary queue reopened twice.
    sample = load_fixture()
    parent_id, child_id, result_id = sample["ids"]
    responses.update(sample["responses"])
    responses["advanced-executors"] = dict(executors=[], candidates=[])
    responses["automation-policy"] = dict(policy=responses["status"]["automationPolicy"])
    registry["items"].clear()
    registry["coverage"] = [dict(id="p", label="Project Publisher", coverage="separate", note="Публикации не показаны."), dict(id="f", label="Forma", coverage="tasks", note="Инструмент.")]
    registry["sources"] = dict(tove=dict(label="Шорёк", ok=True, note="программа закрыта, показано сохранённое в её базе"), mixar=dict(label="Mixar", ok=False, error="файл повреждён"),
                               snarkbridge=dict(label="SnarkBridge", ok=True), publisher=dict(label="Project Publisher", ok=True))
    registry["items"] += [
        dict(system="snarkbridge", externalId="agent_1", title="chatgpt → Мастерская", state="waiting", progress="в очереди", updatedAt=AT, taskId=parent_id, task=dict(id=parent_id, title="Контроль родительского поручения", state="paused")),
        dict(system="publisher", externalId="город:site", title="Город → site", state="done", progress="опубликовано", updatedAt=AT, url="https://site.example/work")]
    responses["tasks/" + result_id]["task"]["result"]["changedFiles"] = ["Смета, итог.md", "run.cmd"]
    responses["tasks/" + result_id + "/tree"]["tree"]["attempts"][0]["load"] = dict(ramMiB=1536, vramMiB=512, gpuPercent=31.4, cpuPercent=0, samples=4)
    forbidden.clear()
    page.reload()
    parent_title = "Контроль родительского поручения"
    child_title = "Контроль дочернего поручения"
    expect(page.locator(".taskLine .goalStageTitle", has_text=parent_title)).to_have_count(1)
    expect(page.locator(".goalStageTitle", has_text=child_title)).to_have_count(1)
    expect(page.locator(".taskProgress")).to_have_count(1)
    expect(page.locator(".taskProgress")).to_contain_text("результат принят")
    parent_row = page.locator(".taskLine", has=page.locator(".goalStageTitle", has_text=parent_title))
    coverage = page.locator("details", has=page.get_by_text("Что из программ сюда попадает (отдельно ведут работу: 1)", exact=True)).last
    expect(coverage).to_contain_text("Project Publisher: Публикации не показаны.")
    expect(coverage).not_to_contain_text("Forma")
    # The same work in another program is one task with a note, not a second task.
    same = page.locator("details", has=page.get_by_text("Те же поручения в других программах (1)", exact=True)).last
    expect(same).to_contain_text("Контроль родительского поручения · на паузе · там: в очереди")
    foreign = page.locator("details", has=page.get_by_text("Работа других программ (1)", exact=True)).last
    expect(foreign).to_contain_text("Project Publisher: Город → site · опубликовано")
    expect(foreign.locator("a", has_text="Открыть в программе")).to_have_attribute("href", "https://site.example/work")
    expect(page.locator(".secondaryBlock")).to_contain_text(["Шорёк: программа закрыта, показано сохранённое в её базе"])
    expect(page.locator(".secondaryBlock")).to_contain_text(["Mixar: не прочитан · файл повреждён"])
    # A silent list of finished pictures is not a reason to doubt the owner's own decisions.
    expect(page.locator("#tasks-mine small")).to_have_text("0")
    print("Other programs: joined task, foreign work, saved copy and damaged source passed", flush=True)
    # Technical details are folded on purpose; open the row the way a person would reach it.
    parent_row.evaluate("""row => { for (let e = row; e; e = e.parentElement) if (e.tagName === 'DETAILS') e.open = true; }""")
    parent_row.get_by_text("Технические подробности", exact=True).click()
    parent_row.get_by_text("Подзадачи (1)", exact=True).click()
    to_child = page.get_by_role("link", name=child_title, exact=True)
    expect(to_child).to_have_attribute("href", "/agent-ops?task=" + child_id)
    to_child.click()
    detail = page.locator(".opsDetail")
    parent_link = detail.get_by_role("link", name="Исходное поручение · " + parent_title)
    expect(parent_link).to_have_attribute("href", "/agent-ops?task=" + parent_id)
    expect(detail.get_by_text("События", exact=False)).to_be_visible()
    accepted_title = "Контроль принятого результата"
    detail.get_by_text("Подзадачи (1)", exact=True).click()
    result_link = detail.get_by_role("link", name=accepted_title, exact=True)
    expect(result_link).to_have_attribute("href", "/agent-ops?task=" + result_id)
    result_link.click()
    accepted = responses["tasks/" + result_id]
    assert accepted["summary"]["lastProgress"]["at"] == accepted["task"]["finishedAt"]
    timestamp = page.evaluate("at => new Date(at).toLocaleString('ru-RU')", accepted["task"]["finishedAt"])
    expect(page.locator(".opsTask:has(.opsDetail) .taskProgress")).to_have_text(
        "Последнее продвижение · результат принят · " + timestamp)
    expect(detail.locator(".opsChecks li.ok", has_text="Сохранён проверяемый результат")).to_be_visible()
    expect(detail.locator(".opsChecks li.ok", has_text="✓ receipt.txt")).to_be_visible()
    assert calls["tasks/" + result_id + "/tree"] == 0, "the tree must not be read while closed"
    detail.get_by_text("Дерево поручения: проект, цель, подзадачи, попытки и проверки", exact=True).click()
    tree = detail.locator(".taskTree")
    expect(tree.locator(".taskTreePath")).to_contain_text("Входит в: " + parent_title)
    expect(tree.locator(".taskTreePath")).to_contain_text("Входит в: " + child_title)
    tree.get_by_text("Попытка 1", exact=False).first.click()
    tree.get_by_text("подтверждено 1 из 1", exact=False).first.click()
    expect(tree.get_by_text("Сохранён проверяемый результат", exact=False).first).to_be_visible()
    expect(tree).to_contain_text("Память до 1,5 ГБ, видеопамять до 512 МБ, GPU до 31% · замеров 4")
    expect(detail.locator("summary", has_text="Уточнить")).to_have_count(0)
    detail.get_by_text("Открыть документ в своей программе (1)", exact=True).click()
    detail.get_by_role("button", name="Открыть Смета, итог.md").click()
    expect(detail.get_by_text("Открыто: Смета, итог.md")).to_be_visible()
    assert writes.pop() == ("open-file", dict(index=0)) and not writes
    expect(tree).to_contain_text("Принят")
    detail.locator("summary", has_text="Вернуть на доработку").click()
    detail.get_by_label("Что нужно доделать").fill("Добавить дату")
    detail.get_by_role("button", name="Вернуть на доработку", exact=True).click()
    expect(detail.get_by_text("Замечания сохранены.", exact=False)).to_be_visible()
    review_id = responses["tasks/" + result_id]["task"]["reviews"][-1]["id"]
    assert writes == [("owner-review", dict(reviewId=review_id, decision="rework", note="Добавить дату"))], writes
    for width in widths:
        page.set_viewport_size({"width": width, "height": 900})
        overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        assert overflow <= 1, ("tree", width, overflow)
    print("Task tree: parents, attempt, check, result and five widths passed", flush=True)
    detail.get_by_role("link", name="Исходное поручение · " + child_title).click()
    expect(parent_link).to_be_visible()
    clarify = detail.locator("details", has_text="Уточнить").last
    clarify.locator("summary").click()
    clarify.get_by_label("Уточнение к поручению").fill("Маяк синий")
    clarify.get_by_role("button", name="Сохранить уточнение", exact=True).click()
    expect(clarify).to_contain_text("Уточнение сохранено.")
    assert writes[-1] == ("clarify", dict(text="Маяк синий")), writes
    budget = detail.locator("details", has_text="Бюджет времени").last
    expect(budget).to_have_count(1)
    budget.locator("summary").click()
    budget.get_by_label("Новый предел, минут").fill("45")
    budget.get_by_label("Почему меняешь бюджет").fill("Большой файл")
    budget.get_by_role("button", name="Изменить бюджет", exact=True).click()
    expect(budget).to_contain_text("Новый предел 45 мин")
    assert writes[-1] == ("budget", dict(budget=dict(activeMinutes=45), reason="Большой файл")), writes
    print("Rework of an accepted result, a clarification and a budget change sent once each", flush=True)
    # A linked task can already have fallen outside the status window.
    responses["status"]["tasks"] = []
    parent_link.click()
    detail.get_by_text("Подзадачи (1)", exact=True).click()
    expect(detail.get_by_role("link", name=child_title, exact=True)).to_be_visible()
    assert all(calls["tasks/" + task_id] for task_id in sample["ids"])
    assert not errors, errors
    print("Queue restart, six parallel requests, retry, pause, context, accepted file, task links and journal passed", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=LAUNCHER, prefix=".check-tasks-") as tmp:
        folder = Path(tmp)
        (folder / "entry.tsx").write_text(ENTRY, encoding="utf-8")
        (folder / "index.html").write_text(
            '<meta charset="utf-8"><div id="root"></div><script type="module" src="./entry.tsx"></script>',
            encoding="utf-8")
        subprocess.run(["node", "--input-type=module", "-e", BUILD, tmp], cwd=LAUNCHER, check=True)
        with sync_playwright() as playwright:
            chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
            browser = playwright.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
            try:
                exercise(browser.new_page(service_workers="block"), folder / "dist")
            finally:
                browser.close()
