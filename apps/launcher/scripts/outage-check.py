"""What the owner sees in every section when nothing can be read: no invented zeros, no English, no crash. Network is simulated."""
import re
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

bg = runpy.run_path(str(Path(__file__).with_name("background-check.py")))
base = bg["base"]
# Visible text outside the folded technical details.
SCAN = """() => { const rows = []; const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) { const node = walk.currentNode, item = node.parentElement, text = node.textContent.trim();
    if (!text || !item || item.closest('script,style,option') || (item.closest('details') && !item.closest('summary'))) continue;
    const box = item.getBoundingClientRect(); if (!box.width || !box.height || getComputedStyle(item).visibility === 'hidden') continue;
    rows.push(text); } return rows; }"""
ZERO = re.compile(r"(?<![\d.,:/#-])0(?![\d.,:/])")
ENGLISH = re.compile(r"\b(fetch|failed|error|not found|undefined|null|NaN|Invalid Date|timeout|HTTP \d+)\b", re.I)
MODES = {"503": "источник временно недоступен", "403": "дополнительные права", "abort": "временно недоступен"}


def stand_for(mode):
    class Stand(bg["Stand"]):
        def serve(self, route):
            path = base["urlsplit"](route.request.url).path
            if route.request.method == "GET" and (path.startswith("/api/") or path == base["PUBLISHER"]):
                self.calls[path] += 1
                if mode == "abort":
                    return route.abort()
                return route.fulfill(status=int(mode), json={"error": "Временный сбой" if mode == "503" else "Доступ закрыт"})
            return super().serve(route)
    return Stand


def outage(browser, dist, sample, mode):
    context = browser.new_context(viewport=dict(width=1366, height=900), service_workers="block")
    stand = stand_for(mode)(context, dist, sample)
    page = context.new_page()
    page.set_default_timeout(15000)
    page.on("pageerror", lambda error: stand.errors.append(str(error)))
    page.goto(base["ORIGIN"] + "/#owner-code=test-workshop")
    expect(page.get_by_role("tab", name="Сегодня", exact=True)).to_be_visible()
    page.wait_for_timeout(900)
    found = []
    for name in base["TABS"]:
        page.get_by_role("tab", name=name, exact=True).click()
        page.wait_for_timeout(700)
        for text in page.evaluate(SCAN):
            if ZERO.search(text) or ENGLISH.search(text):
                found.append((mode, name, text[:160]))
    assert not found, ("shown as a fact or in English while nothing could be read", found)
    page.get_by_role("tab", name="Задачи", exact=True).click()
    expect(page.locator(".workshopDataNotice").first).to_contain_text(re.compile(MODES[mode], re.I))
    details = page.locator(".workshopDataNotice details").first
    expect(details).not_to_have_attribute("open", "")
    assert not stand.errors, stand.errors
    context.close()
    print("Sources answer", mode, "in", len(base["TABS"]), "sections: no invented zero, no English, no crash", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=base["LAUNCHER"], prefix=".check-outage-") as tmp:
        folder = Path(tmp)
        base["build"](folder / "dist")
        sample = base["fixture"](folder)
        with sync_playwright() as playwright:
            chrome = base["os"].environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
            browser = playwright.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
            try:
                for mode in MODES:
                    outage(browser, folder / "dist", sample, mode)
            finally:
                browser.close()
