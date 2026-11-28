import { describe, expect, it } from "vitest";
import { createWebReader, pageEmails, pageText, privateAddress } from "./web-reader";

const page = (body: string, status = 200, headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" }) => new Response(body, { status, headers });
function reader(routes: Record<string, () => Response>, dns: Record<string, string[]> = {}) {
  const asked: string[] = [];
  const web = createWebReader({ resolve: async host => dns[host] ?? ["93.184.216.34"], fetchImpl: (async (url: string) => { asked.push(String(url)); const hit = Object.entries(routes).find(([prefix]) => String(url).startsWith(prefix)); return hit ? hit[1]() : page("", 404); }) as unknown as typeof fetch });
  return { web, asked };
}

describe("public web reader for the partner mailing", () => {
  it("never connects to loopback, private or link-local addresses, also after a redirect", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.5", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1"]) expect(privateAddress(ip)).toBe(true);
    expect(privateAddress("93.184.216.34")).toBe(false);
    const { web, asked } = reader({ "https://evil.example/": () => new Response("", { status: 302, headers: { location: "http://intranet.example/admin" } }) }, { "intranet.example": ["192.168.1.1"] });
    await expect(web.read("http://localhost:4317/api")).rejects.toThrow(/private_host|bad_port/);
    await expect(web.read("http://127.0.0.1/")).rejects.toThrow(/private_host/);
    await expect(web.read("file:///C:/secret.txt")).rejects.toThrow(/bad_url/);
    await expect(web.read("https://user:pw@site.example/")).rejects.toThrow(/bad_url/);
    await expect(web.read("https://evil.example/")).rejects.toThrow(/private_host/);
    expect(asked).toEqual(["https://evil.example/"]);
  });

  it("returns text, public emails and contact links first", async () => {
    const html = `<html><head><title>Студия &laquo;Свет&raquo;</title><meta name="description" content="Мультимедиа для выставок"><script>var a="x@y.js"</script></head>
      <body><a href="/works">Проекты</a><a href="/blog">Блог</a><a href="/contacts">Контакты</a><a href="https://other.example/">чужой</a>
      <p>Стенд на Иннопроме 2025</p><a href="mailto:hello@svet.example">Написать</a> sales@svet.example logo@2x.png</body></html>`;
    const { web } = reader({ "https://svet.example/": () => page(html) });
    const result: any = await web.read("https://svet.example/");
    expect(result.title).toBe("Студия «Свет»");
    expect(result.text).toContain("Стенд на Иннопроме 2025");
    expect(result.text).not.toContain("var a");
    expect(result.emails).toEqual(["hello@svet.example", "sales@svet.example"]);
    expect(result.links.map((l: any) => l.text)).toEqual(["Проекты", "Контакты", "Блог"]);
  });

  it("decodes windows-1251 pages and reports a site that blocks robots", async () => {
    const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // «Привет»
    const { web } = reader({ "https://old.example/": () => new Response(cp1251, { headers: { "content-type": "text/html; charset=windows-1251" } }), "https://shy.example/": () => page("no", 403) });
    expect(((await web.read("https://old.example/")) as any).text).toBe("Привет");
    expect(await web.read("https://shy.example/")).toMatchObject({ available: false, reason: "site_blocks_robots" });
  });

  it("searches DuckDuckGo HTML and falls back to Bing", async () => {
    const ddg = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexpo.example%2F&rut=x">Expo <b>Studio</b></a><a class="result__snippet" href="#">Выставочные стенды</a>`;
    const one = reader({ "https://html.duckduckgo.com/": () => page(ddg) });
    expect(await one.web.search("выставочная студия")).toMatchObject({ engine: "duckduckgo", results: [{ url: "https://expo.example/", title: "Expo Studio", snippet: "Выставочные стенды" }] });
    const bing = `<li class="b_algo"><h2><a href="https://event.example/">Event</a></h2><p>Агентство</p></li>`;
    const two = reader({ "https://html.duckduckgo.com/": () => page("<html>anomaly</html>"), "https://www.bing.com/": () => page(bing) });
    expect(await two.web.search("event агентство")).toMatchObject({ engine: "bing", results: [{ url: "https://event.example/", title: "Event" }] });
  });

  it("keeps helpers honest", () => {
    expect(pageText("<p>a&nbsp;b</p><p>c</p>").text).toBe("a b\nc");
    expect(pageEmails("write@example.com info@real.example")).toEqual(["info@real.example"]);
  });
});
