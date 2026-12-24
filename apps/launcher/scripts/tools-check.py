"""The tools catalog in a real browser: every record of the working catalog of 22.12.2026, the settings of the owner's browser, no calls."""
import json
import os
import re
import runpy
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

command = runpy.run_path(str(Path(__file__).with_name("command-check.py")))
project, LAUNCHER, ORIGIN, ROOT, BUILD = (command[name] for name in ("project", "LAUNCHER", "ORIGIN", "ROOT", "BUILD"))
ENTRIES = json.loads((LAUNCHER / "src" / "catalog-snapshot.json").read_text(encoding="utf8"))
USED = {"executor:claude_code": ("2026-12-15T10:00:00.000Z", 203), "tools:snarkbrowser": ("2026-12-02T09:00:00.000Z", 22), "executor:codex_cli": ("2026-12-21T10:00:00.000Z", 468)}


class ToolsStand(command["CommandStand"]):
    def __init__(self, context, dist, api):
        super().__init__(context, dist, api)
        self.replies[ROOT + "catalog"] = {"entries": [{**entry, **({"lastUsed": dict(at=USED[entry["id"]][0], uses=USED[entry["id"]][1])} if entry["id"] in USED else {})} for entry in ENTRIES]}

    def serve(self, route):
        path = urlsplit(route.request.url).path
        if route.request.method == "GET" and path.startswith(ROOT + "catalog/"):
            entry = next((item for item in ENTRIES if item["id"] == unquote(path[len(ROOT + "catalog/"):])), None)
            details = {"projects": [], "spend": dict(calls=12, paidCalls=2, usd=0.25, unpriced=1)} if entry and entry["kind"] == "executor" else {"projects": [], **({"models": [dict(id=f"up:{n}", name=f"Upscaler {n}", local=True, available=n > 0) for n in range(16)]} if entry and entry["id"] == "models:upscale" else {})}
            return route.fulfill(status=200 if entry else 404, json={"ok": True, "entry": {**entry, "details": details}} if entry else {"error": "Нет такой записи"})
        return super().serve(route)


def check(page, stand):
    page.set_default_timeout(8000)
    page.on("pageerror", lambda err: stand.errors.append(str(err)))
    page.goto(ORIGIN + "/#tools&owner-code=test-workshop")
    catalog = page.get_by_role("region", name="Каталог инструментов")
    cards = catalog.locator(".workshopDiscoveryCard")
    search = page.get_by_label("Поиск инструмента", exact=True)
    category = catalog.get_by_role("combobox", name="Категория")
    button = lambda name: catalog.get_by_role("button", name=name, exact=True)
    inspector = catalog.locator(".workshopDiscoveryInspector")
    # Folded by default: the launch cards come first, the reference opens on demand.
    fold = catalog.get_by_role("button", name=re.compile("Справочник: всё, что умеет Мастерская"))
    expect(fold).to_have_attribute("aria-expanded", "false", timeout=20000)
    expect(cards).to_have_count(0)
    fold.click()
    expect(cards).to_have_count(len(ENTRIES), timeout=20000)

    search.fill("Patchy")
    expect(cards.first).to_contain_text("Patchy · PSD/PSB")
    found = cards.count()
    assert 0 < found < 5, found
    search.fill("")
    seen = {}
    for name in ["Изображения", "Видео", "3D", "Векторная графика", "Музыка и звук", "Интерактив", "Программирование", "Исследования", "Организация", "Системные инструменты", "Текст и языковые модели"]:
        category.select_option(name)
        seen[name] = cards.count()
        assert 0 < seen[name] < len(ENTRIES), (name, seen[name])
    category.select_option("")
    print("Every category holds real records:", seen, flush=True)

    local = catalog.get_by_label("Локальные", exact=True)
    local.check()
    here = cards.count()
    expect(catalog.locator(".workshopDiscoveryCardTitle", has_text="Claude Code (подписка Claude)")).to_have_count(0)
    expect(catalog.locator(".workshopDiscoveryCardTitle", has_text="Qwen4 35B")).to_have_count(1)
    assert here == sum(entry["place"] != "cloud" for entry in ENTRIES), here
    local.uncheck()
    catalog.get_by_label("Без оплаты", exact=True).check()
    assert cards.count() == sum(entry["cost"] in ("local", "free", "none") for entry in ENTRIES)
    catalog.get_by_label("Без оплаты", exact=True).uncheck()

    search.fill("Удалить фон")
    expect(catalog).to_contain_text("Отдельного инструмента или модели для удаления фона в каталоге нет")
    button("Показать правку по описанию").click()
    expect(catalog.locator(".workshopDiscoveryCardTitle", has_text="Qwen-Image-Edit")).to_have_count(1)
    search.fill("")
    print("Local by place, free by price, honest answer about background removal", flush=True)

    catalog.locator(".workshopDiscoveryCardTitle", has_text="Tesseract · ").click()
    for text in ("Установлен", "На этом компьютере", "7 GiB VRAM", "Без оплаты, локально"):
        expect(inspector).to_contain_text(text)
    catalog.locator(".workshopDiscoveryCardTitle", has_text=re.compile("^H3$")).click()
    expect(inspector).to_contain_text("Не проверялась: узнать можно только запуском")
    catalog.locator(".workshopDiscoveryCardTitle", has_text="Claude Code (подписка Claude)").click()
    expect(inspector).to_contain_text("Вызовов моделей 12, из них платных 2 на 0,25 USD; цена не сообщена у 1")
    expect(inspector).to_contain_text("записано 203")
    catalog.locator(".workshopDiscoveryCardTitle", has_text="Модели: Аудио").click()
    expect(inspector).to_contain_text("озвучка текста")
    expect(inspector).to_contain_text("Установка не нужна")
    button("Закрыть карточку").click()

    # The owner, 24.12.2026: a tile far down the list was clicked and the card opened above it, out of sight.
    title = catalog.locator(".workshopDiscoveryCardTitle", has_text="Модели: Апскейл")
    for width in (390, 1366):
        page.set_viewport_size({"width": width, "height": 844})
        title.scroll_into_view_if_needed()
        title.click()
        expect(inspector).to_have_count(1)
        expect(inspector.locator("h3")).to_be_in_viewport()
        expect(inspector).to_contain_text("Какие модели · 16")
        expect(inspector).to_contain_text("Upscaler 3 · на этом компьютере")
        expect(inspector).to_contain_text("Upscaler 0 · сейчас недоступна")
        assert inspector.bounding_box()["y"] > title.bounding_box()["y"], width
        page.screenshot(path=str(BUILD / f"upscale-{width}.png"))
        title.click()
        expect(inspector).to_have_count(0)
    catalog.locator(".workshopDiscoveryCardTitle", has_text="Модели: Аудио").click()
    button("Закрыть карточку").click()

    button("Недавно использованные").click()
    expect(cards).to_have_count(3)
    assert [text.split("\n")[0] for text in cards.all_inner_texts()] == ["Codex CLI (подписка ChatGPT)", "Claude Code (подписка Claude)", "SnarkBrowser · веб-сценарии и совместные вкладки"]
    button("Недавно открытые").click()
    expect(cards.first).to_contain_text("Модели: Аудио")
    button("Все").click()
    cards.filter(has_text="Forma · ").get_by_role("button", name="В избранное", exact=True).click()
    cards.filter(has_text="Tela FL2VA").get_by_role("button", name="В избранное", exact=True).click()
    page.reload()
    button("Избранное").click()
    expect(cards).to_have_count(2, timeout=20000)
    cards.filter(has_text="Tela FL2VA").get_by_role("button", name="Убрать из избранного", exact=True).click()
    expect(cards).to_have_count(1)
    page.reload()
    expect(cards).to_have_count(1, timeout=20000)
    expect(cards.first).to_contain_text("Forma · ")
    button("Все").click()
    for width in (390, 1366, 1920):
        page.set_viewport_size({"width": width, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), ("overflow", width)
    assert not stand.errors, stand.errors
    assert not stand.saved
    print("Recorded use, favourites after two reloads, cards of three kinds and three widths passed", flush=True)


if __name__ == "__main__":
    BUILD.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD) as temp:
        dist = Path(temp) / "launcher"
        project["build"](LAUNCHER, dist, ORIGIN)
        api = project["Library"]()
        try:
            with sync_playwright() as pw:
                exe = os.environ.get("WORKSHOP_CHROMIUM_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
                browser = pw.chromium.launch(executable_path=exe, args=["--disable-gpu"])
                try:
                    context = browser.new_context(viewport={"width": 1366, "height": 800}, service_workers="block")
                    stand = ToolsStand(context, dist, api)
                    check(context.new_page(), stand)
                finally:
                    browser.close()
        finally:
            api.close()
