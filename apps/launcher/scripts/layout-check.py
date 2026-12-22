"""Every section at five widths: nothing covers a control, no text is cut without a hint, every control has a name and is
reached by Tab with a visible focus, nothing loads forever when the services are silent, nothing is asked twice at once.

By default the stand with the real queue and the catalog of 22.12.2026. `--live http://127.0.0.1:5172` looks at the working
Workshop as a guest: only GET requests leave the page, nothing is saved. WORKSHOP_SHOTS=<folder> keeps pictures of the stand.
"""
import json
import os
import re
import runpy
import sys
import tempfile
from collections import Counter
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

os.environ["WORKSHOP_JOURNEY"] = "1"
journey = runpy.run_path(str(Path(__file__).with_name("journey-check.py")))
project, LAUNCHER, ORIGIN, ROOT, BUILD, ready = (journey[name] for name in ("project", "LAUNCHER", "ORIGIN", "ROOT", "BUILD", "ready"))
TABS, IDS = journey["face"]["TABS"], journey["face"]["IDS"]
WIDTHS = [(1920, 1080), (1440, 900), (1366, 768), (1280, 800), (390, 844)]
ENTRIES = json.loads((LAUNCHER / "src" / "catalog-snapshot.json").read_text(encoding="utf8"))
SHOTS = os.environ.get("WORKSHOP_SHOTS")
CONTROLS = "button,a[href],input:not([type=hidden]),select,textarea,summary,[role=tab],[role=switch],[tabindex='0']"

LOOK = """controls => {
  const shown = el => { const box = el.getBoundingClientRect(), style = getComputedStyle(el); return box.width > 2 && box.height > 2 && style.visibility !== 'hidden' && style.opacity !== '0' && el.checkVisibility?.() !== false; };
  const label = el => (el.getAttribute('aria-label') || el.innerText || el.title || el.placeholder || el.name || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 60);
  const named = el => !!(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title || el.innerText?.trim() || el.labels?.length || el.placeholder || el.querySelector?.('img[alt]:not([alt=""]),svg title') || el.value && ['submit', 'button'].includes(el.type));
  const scrollable = el => { for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) { const style = getComputedStyle(up); if (/(auto|scroll)/.test(style.overflowX) && up.scrollWidth > up.clientWidth) return true; } return false; };
  const covered = [], nameless = [], cut = [], outside = [];
  const from = scrollY;
  for (const el of document.querySelectorAll(controls)) {
    if (!shown(el) || getComputedStyle(el).pointerEvents === 'none') continue;
    if (!named(el)) nameless.push(el.outerHTML.slice(0, 140));
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const box = el.getClientRects()[0] ?? el.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) { if (!scrollable(el)) outside.push(label(el)); continue; }
    const top = document.elementFromPoint(x, y);
    if (top && top !== el && !el.contains(top) && !top.contains(el) && !(el.labels && [...el.labels].some(item => item.contains(top)))) covered.push(label(el) + ' <- ' + (top.className?.baseVal ?? top.className ?? top.tagName) + ' ' + label(top));
  }
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), seen = new Set();
  while (walk.nextNode()) {
    const el = walk.currentNode.parentElement; if (!walk.currentNode.textContent.trim() || !el || seen.has(el) || el.closest('script,style,option,textarea,pre,svg') || !shown(el)) continue;
    seen.add(el);
    for (let box = el; box && box !== document.body; box = box.parentElement) {
      const style = getComputedStyle(box); if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const wide = /(hidden|clip)/.test(style.overflowX) && box.scrollWidth > box.clientWidth + 2, high = /(hidden|clip)/.test(style.overflowY) && box.scrollHeight > box.clientHeight + 3;
      if (!wide && !high) break;
      const range = document.createRange(); range.selectNodeContents(walk.currentNode); const text = range.getBoundingClientRect(), frame = box.getBoundingClientRect();
      const lost = wide && text.right > frame.right + 2 || high && text.bottom > frame.bottom + 4;
      const told = !!el.closest('[title],[aria-label]') || !!box.closest('[title],[aria-label]');
      if (lost && !told) cut.push(walk.currentNode.textContent.trim().slice(0, 60) + ' in .' + (box.className?.baseVal ?? box.className ?? box.tagName));
      break;
    }
  }
  scrollTo(0, from);
  return { covered, nameless, cut, outside, wide: document.documentElement.scrollWidth - document.documentElement.clientWidth };
}"""
FOCUS = """controls => {
  const el = document.activeElement; if (!el || el === document.body) return null;
  if (!el.dataset.seen) { el.dataset.seen = '1'; }
  const style = getComputedStyle(el), host = el.closest('label') ?? el;
  const frame = getComputedStyle(el.closest('label') ?? el.parentElement);
  const ring = frame.boxShadow !== 'none' || style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 || style.boxShadow !== 'none' || getComputedStyle(host).boxShadow !== 'none' || getComputedStyle(host).outlineStyle !== 'none';
  return { ring, text: (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.outerHTML).trim().slice(0, 60) };
}"""
MISSED = """controls => [...document.querySelectorAll(controls)].filter(el => {
  const box = el.getBoundingClientRect(), style = getComputedStyle(el);
  if (box.width <= 2 || box.height <= 2 || style.visibility === 'hidden' || el.checkVisibility?.() === false || el.disabled || el.closest('fieldset[disabled],[inert]') || el.dataset.seen) return false;
  if (el.getAttribute('role') === 'tab' && el.getAttribute('aria-selected') !== 'true') return false; // reached by arrows
  if (el.type === 'radio' && document.querySelector(`input[type=radio][name="${CSS.escape(el.name)}"][data-seen]`)) return false;
  return true;
}).map(el => (el.getAttribute('aria-label') || el.innerText || el.outerHTML).trim().slice(0, 80))"""


class LayoutStand(journey["JourneyStand"]):
    silent = False

    def __init__(self, context, dist, api):
        super().__init__(context, dist, api)
        self.log = []

    def serve(self, route):
        request = route.request
        if "/api/" in request.url:
            self.log.append((request.method, request.url))
            if self.silent and request.method == "GET":
                return None  # a service that took the request and never answers
            if request.url.split("?")[0].endswith(ROOT + "catalog"):
                return route.fulfill(json={"entries": ENTRIES})
        return super().serve(route)


def look(page, where, problems):
    found = page.evaluate(LOOK, CONTROLS)
    for kind in ("covered", "nameless", "cut", "outside"):
        problems += [(where, kind, item) for item in found[kind]]
    if found["wide"] > 1:
        problems.append((where, "wide", found["wide"]))


def keyboard(page, where, problems):
    page.evaluate("document.activeElement?.blur(); document.querySelectorAll('[data-seen]').forEach(el => delete el.dataset.seen); scrollTo(0, 0);"
                  "const start = document.createElement('i'); start.id = 'tab-start'; start.tabIndex = -1; document.body.prepend(start); start.focus()")
    dull, first = [], None
    for step in range(600):
        page.keyboard.press("Tab")
        state = page.evaluate(FOCUS, CONTROLS)
        if state is None:
            if step > 3:
                break
            continue
        if not state["ring"]:
            dull.append(state["text"])
    page.evaluate("document.getElementById('tab-start')?.remove()")
    problems += [(where, "no visible focus", text) for text in dict.fromkeys(dull)]
    problems += [(where, "not reached by Tab", text) for text in page.evaluate(MISSED, CONTROLS)]
    return step


def tour(page, stand, live):
    problems, steps = [], {}
    for width, height in WIDTHS:
        page.set_viewport_size({"width": width, "height": height})
        for label, name in zip(TABS, IDS):
            if not live:
                stand.log.clear()
            page.get_by_role("tab", name=label, exact=True).click()
            page.wait_for_timeout(1500 if live else 700)
            if width == WIDTHS[0][0] and not live:
                twice = {url: count for (method, url), count in Counter(stand.log).items() if method == "GET" and count > 1}
                problems += [(label, "asked twice at once", (url.split("?")[0].replace(ORIGIN, ""), count)) for url, count in twice.items()]
            look(page, f"{label} {width}", problems)
            if width == 1366:
                steps[label] = keyboard(page, label, problems)
                page.evaluate("scrollTo(0, 0)")
                if SHOTS and not live:
                    page.screenshot(path=str(Path(SHOTS) / f"{IDS.index(name) + 1:02d}-{name}.png"))
    return problems, steps


def planted(page):
    """The check itself: each defect put on the page by hand must be found, or a clean report means nothing."""
    page.evaluate("""() => { const box = document.createElement('div'); box.id = 'planted'; box.style.cssText = 'position:relative;padding:20px';
      box.innerHTML = `<button id="a" style="width:90px">Закрытая</button><div style="position:absolute;inset:0 auto auto 0;width:140px;height:60px;background:red;z-index:9"></div>
        <button style="margin-left:200px;width:20px;height:20px"></button><div style="width:60px;overflow:hidden;white-space:nowrap">Очень длинная обрезанная надпись</div>
        <button style="outline:0;box-shadow:none" onfocus="this.style.outline='0'">Без рамки</button><span tabindex="-1" role="switch" style="display:inline-block;width:30px;height:20px">Недоступный</span>`;
      document.querySelector('main, #root').append(box); }""")
    found = page.evaluate(LOOK, CONTROLS)
    assert any("Закрытая" in item for item in found["covered"]) and found["nameless"] and any("обрезанная" in item for item in found["cut"]), found
    problems = []
    keyboard(page, "planted", problems)
    assert any(kind == "no visible focus" and "Без рамки" in text for _, kind, text in problems), problems[:5]
    assert any(kind == "not reached by Tab" and "Недоступный" in text for _, kind, text in problems), problems[:5]
    page.evaluate("document.getElementById('planted').remove()")
    print("Five planted defects are found", flush=True)


def silent(browser, dist, api):
    context = browser.new_context(viewport={"width": 1366, "height": 900}, service_workers="block")
    stand = LayoutStand(context, dist, api)
    page = context.new_page()
    page.on("pageerror", lambda error: stand.errors.append(str(error)))
    page.clock.install()
    page.goto(ORIGIN + "/#today&owner-code=test-workshop")
    expect(page.get_by_role("tab", name="Сегодня", exact=True)).to_be_visible()
    page.clock.run_for(3000)
    page.wait_for_timeout(500)
    stand.silent = True
    endless = []
    for label in TABS:
        page.get_by_role("tab", name=label, exact=True).click()
        for _ in range(26):
            page.clock.run_for(5000)
            page.wait_for_timeout(12)
        endless += [(label, text) for text in page.evaluate("""() => [...document.querySelectorAll('.spin,[aria-busy=true],p,span,strong,small,button')].filter(el => el.checkVisibility() && el.getBoundingClientRect().height > 1
          && (el.matches('.spin,[aria-busy=true]') || (!el.children.length && /^(Загруж|Загрузка|Читаю|Проверяю)/.test(el.textContent.trim())))).map(el => (el.matches('.spin') ? 'spinner in ' + (el.parentElement.innerText || el.parentElement.className) : el.innerText).slice(0, 90))""")]
    context.unroute_all(behavior="ignoreErrors")
    context.close()
    assert not endless, ("still loading after two minutes of silence", list(dict.fromkeys(endless)))
    assert not stand.errors, stand.errors
    print("Silent services: two minutes later no section is still loading", flush=True)


def report(problems):
    grouped = {}
    for where, kind, item in problems:
        grouped.setdefault((kind, str(item)), []).append(where)
    lines = [f"{kind}: {item}  @ {', '.join(dict.fromkeys(places))[:120]}" for (kind, item), places in grouped.items()]
    print("\n".join(lines[:70]), flush=True)
    assert not lines, f"{len(lines)} layout problems"


if __name__ == "__main__":
    live = sys.argv[sys.argv.index("--live") + 1].rstrip("/") if "--live" in sys.argv else None
    BUILD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp, sync_playwright() as pw:
        chrome = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
        browser = pw.chromium.launch(executable_path=chrome, args=["--disable-gpu"])
        try:
            if live:
                assert re.fullmatch(r"http://127\.0\.0\.1:\d+", live), "only this computer"
                context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
                context.route("**/*", lambda route: route.continue_() if route.request.method == "GET" else route.abort())
                page, errors = context.new_page(), []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(live + "/#today")
                expect(page.get_by_role("tab", name="Сегодня", exact=True)).to_be_visible(timeout=20000)
                page.wait_for_timeout(5000)
                problems, steps = tour(page, None, True)
                print("Live, as a guest. Tab stops:", steps, "script errors:", errors, flush=True)
                report(problems)
                assert not errors, errors
            else:
                dist = Path(temp) / "launcher"
                project["build"](LAUNCHER, dist, ORIGIN)
                api = project["Library"]()
                try:
                    api.send(method="POST", path=project["LIB"] + "/add", body={"path": api.fixture["first"]})
                    api.send(action="today-sample")
                    context = browser.new_context(viewport={"width": 1366, "height": 768}, service_workers="block")
                    stand = LayoutStand(context, dist, api)
                    page = context.new_page()
                    page.set_default_timeout(10000)
                    page.on("pageerror", lambda error: stand.errors.append(str(error)))
                    page.goto(ORIGIN + "/#today&owner-code=test-workshop")
                    ready(page)
                    planted(page)
                    problems, steps = tour(page, stand, False)
                    print("Tab stops by section:", steps, flush=True)
                    assert not stand.errors, stand.errors
                    context.close()
                    report(problems)
                    print(len(TABS), "sections at", len(WIDTHS), "widths: nothing covered, cut, nameless, out of reach or asked twice", flush=True)
                    silent(browser, dist, api)
                finally:
                    api.close()
        finally:
            browser.close()
