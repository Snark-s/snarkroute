import { describe, expect, it } from "vitest";
import { digestHtml } from "./html-text";

describe("plain-HTTP digest", () => {
  it("keeps short static pages without scripts as they are", () => {
    const digest = digestHtml("<html><head><title>T</title></head><body><p>Коротко &amp; ясно.</p><a href='/x'>x</a></body></html>", "https://site.example/");
    expect(digest).toMatchObject({ title: "T", text: "Коротко & ясно.\nx", needsBrowser: false });
    expect(digest.links).toEqual([{ url: "https://site.example/x", text: "x" }]);
  });

  it("asks for the browser for an empty mount point even when some static text surrounds it", () => {
    const html = `<html><body><h1>Service</h1><p>${"Static intro text. ".repeat(30)}</p><div id="swagger-ui"></div><script src="/ui.js"></script></body></html>`;
    const digest = digestHtml(html, "https://site.example/");
    expect(digest.needsBrowser).toBe(true);
    expect(digest.reasons.join(" ")).toContain("#swagger-ui");
  });

  it("asks for the browser when a scripted page has almost no text or asks to enable JavaScript", () => {
    expect(digestHtml("<html><body><noscript>Please enable JavaScript</noscript><script>x()</script></body></html>", "https://a.example/").needsBrowser).toBe(true);
    expect(digestHtml("<html><body><div id=\"__next\"></div><script>x()</script></body></html>", "https://a.example/").reasons.length).toBeGreaterThan(0);
  });
});
