"""Background load of the built launcher: every section, a hidden window, closed sections, leaks. All network is simulated."""
import json
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("dashboard-check.py")))
ORIGIN, TABS = base["ORIGIN"], base["TABS"]
OPS = "/api/agent-ops/"
# Sources that several sections show on purpose.
SHARED = {OPS + "owner-questions", OPS + "secretary", OPS + "catalog", OPS + "project-context", "/api/libraries/projects", "/api/system/secretary/questions", "/api/system/snarkbridge/pending"}
# Counts what stays alive: intervals and listeners of window and document. One-off timeouts end by themselves.
PROBE = """
(() => {
  const live = { intervals: new Set(), listeners: new Map() };
  const set = window.setInterval, clear = window.clearInterval;
  window.setInterval = (...args) => { const id = set(...args); live.intervals.add(id); return id; };
  window.clearInterval = id => { live.intervals.delete(id); clear(id); };
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
    const key = (type, fn, options) => type + "/" + (typeof options === "object" ? !!options?.capture : !!options);
    target.addEventListener = (type, fn, options) => { const k = key(type, fn, options); const set = live.listeners.get(k) ?? new Set(); set.add(fn); live.listeners.set(k, set); return add(type, fn, options); };
    target.removeEventListener = (type, fn, options) => { live.listeners.get(key(type, fn, options))?.delete(fn); return remove(type, fn, options); };
  }
  window.__live = () => ({ intervals: live.intervals.size, listeners: Object.fromEntries([...live.listeners].map(([k, set]) => [k, set.size]).filter(row => row[1])) });
})();
"""


class Stand(base["Stand"]):
    def __init__(self, context, dist, sample):
        super().__init__(context, dist, sample)
        self.replies.update({
            OPS + "goals": dict(goals=[]), OPS + "tasks": dict(tasks=[], total=0, revision="a"), OPS + "registry": dict(items=[], sources={}),
            OPS + "schedules": dict(jobs=[], sources=[]), OPS + "secretary": dict(reports=[], messages=[]), OPS + "secretary/telegram": dict(configured=False),
            OPS + "secretary/discussions": dict(discussions=[]), OPS + "owner-questions": dict(questions=[], goalQuestions=[], grantRequests=[], activeGrants=[]),
        })

    def serve(self, route):
        path = base["urlsplit"](route.request.url).path
        if route.request.method == "GET" and path.startswith("/api/") and path not in self.replies and path != base["STATUS"] and not path.endswith("/logs"):
            self.calls[path] += 1
            return route.fulfill(status=503, json={"error": "Сервис отключён на стенде"})
        return super().serve(route)


def hide(page, hidden):
    page.evaluate("""value => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange')); }""", hidden)


def open_page(browser, dist, sample, clock):
    context = browser.new_context(viewport=dict(width=1366, height=900), service_workers="block")
    stand = Stand(context, dist, sample)
    page = context.new_page()
    page.set_default_timeout(15000)
    page.on("pageerror", lambda error: stand.errors.append(str(error)))
    if clock:
        page.clock.install()
    else:
        page.add_init_script(PROBE)
    page.goto(ORIGIN + "/#owner-code=test-workshop")
    expect(page.get_by_role("tab", name="Сегодня", exact=True)).to_be_visible()
    return context, stand, page


def minute(page, stand):
    """One simulated minute in steps: a reply that arrives between steps lets the next timer start."""
    stand.calls.clear()
    for _ in range(30):
        page.clock.run_for(2000)
        page.wait_for_timeout(15)
    return {path: count for path, count in stand.calls.items() if count}


def load_check(browser, dist, sample):
    context, stand, page = open_page(browser, dist, sample, clock=True)
    report, sources = {}, {}
    for name in TABS:
        page.get_by_role("tab", name=name, exact=True).click()
        minute(page, stand)  # first reads and the retries of the services that are off on the stand
        shown = minute(page, stand)
        sources[name] = set(shown)
        hide(page, True)
        page.clock.run_for(1000)
        page.wait_for_timeout(60)
        hidden = minute(page, stand)
        assert not hidden, ("requests of a hidden window", name, hidden)
        stand.calls.clear()
        hide(page, False)
        page.clock.run_for(500)
        page.wait_for_timeout(120)
        assert stand.calls, ("a section did not refresh when it became visible", name)
        report[name] = sum(shown.values())
        worst = max(shown.items(), key=lambda row: row[1], default=("", 0))
        assert worst[1] <= 21, ("a source is read more often than every three seconds", name, worst)
        assert report[name] <= 60, ("too many requests a minute", name, shown)
    # What only one section needs must not be read while another one is open.
    common = set.intersection(*sources.values())
    for name in TABS:
        for other in TABS:
            shared = (sources[name] & sources[other]) - common - SHARED
            assert name == other or not shared, ("a closed section keeps reading", name, other, shared)
    print("Requests a minute in an idle visible section:", json.dumps(report, ensure_ascii=False), flush=True)
    print("Hidden window: no requests in any of", len(TABS), "sections; every section refreshed on return", flush=True)
    assert not stand.errors, stand.errors
    context.close()


def change_check(browser, dist, sample):
    """The server's number of state changes: the task list is read at the next status answer, once per change."""
    context, stand, page = open_page(browser, dist, sample, clock=True)
    owner = stand.sample["owner"]
    owner["queue"]["changes"] = 5
    page.get_by_role("tab", name="Задачи", exact=True).click()
    for _ in range(2):
        minute(page, stand)

    def until_status():
        stand.calls.clear()
        for _ in range(40):
            page.clock.run_for(500)
            page.wait_for_timeout(15)
            if stand.calls[base["STATUS"]]:
                break
        assert stand.calls[base["STATUS"]], "no status reading"
        for _ in range(4):
            page.wait_for_timeout(120)
            page.clock.run_for(100)
        return stand.calls[OPS + "tasks"]

    # Right after a list reading: without a change the next status answer brings nothing.
    quiet = [until_status() for _ in range(4)]
    assert 0 in quiet, quiet
    seen = []
    for number in (6, 7):
        owner["queue"]["changes"] = number
        seen.append(until_status())
        assert stand.calls[base["STATUS"]] <= 2, dict(stand.calls)
    # Its own slow turn may fall into the same moment, more than that would be a loop.
    assert all(1 <= count <= 2 for count in seen), seen
    assert not stand.errors, stand.errors
    print("A changed task state reaches the open list with the next status answer, without a loop", flush=True)
    del owner["queue"]["changes"]
    context.close()


def leak_check(browser, dist, sample):
    context, stand, page = open_page(browser, dist, sample, clock=False)

    def tour():
        for name in TABS + ["Сегодня"]:
            page.get_by_role("tab", name=name, exact=True).click()
            page.wait_for_timeout(60)
        page.wait_for_timeout(400)
        return page.evaluate("window.__live()")

    tour()
    before = tour()
    for _ in range(10):
        after = tour()
    assert after == before, ("timers or listeners grow with navigation", before, after)
    print("Ten tours over", len(TABS), "sections leave", before["intervals"], "intervals and", sum(before["listeners"].values()), "listeners unchanged", flush=True)
    assert not stand.errors, stand.errors
    context.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=base["LAUNCHER"], prefix=".check-background-") as tmp:
        folder = Path(tmp)
        base["build"](folder / "dist")
        sample = base["fixture"](folder)
        with sync_playwright() as playwright:
            chrome = base["os"].environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
            browser = playwright.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
            try:
                load_check(browser, folder / "dist", sample)
                change_check(browser, folder / "dist", sample)
                leak_check(browser, folder / "dist", sample)
            finally:
                browser.close()
