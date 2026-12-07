import { describe, expect, it } from "vitest";
import { draftRequestAllowed, effectRequestMatches, siteStorage } from "./actions";

describe("SnarkBrowser D-26 boundaries", () => {
  it("blocks draft writes, form destinations and entered data in GET requests", () => {
    const scope = { values: ["бирюза"], forms: ["https://example.com/send"] };
    expect(draftRequestAllowed("POST", "https://example.com/next", scope)).toBe(false);
    expect(draftRequestAllowed("GET", "https://example.com/send?x=1", scope)).toBe(false);
    expect(draftRequestAllowed("GET", `https://example.com/next?q=${encodeURIComponent("бирюза")}`, scope)).toBe(false);
    expect(draftRequestAllowed("GET", "https://example.com/next", scope)).toBe(true);
  });

  it("binds a reserved request to the exact address and method", () => {
    const target = { url: "https://example.com/edit?id=1", method: "PATCH" as const };
    expect(effectRequestMatches(target, "https://example.com/edit?id=1", "PATCH")).toBe(true);
    expect(effectRequestMatches(target, "https://example.com/edit?id=2", "PATCH")).toBe(false);
    expect(effectRequestMatches(target, "https://example.com/edit?id=1", "POST")).toBe(false);
  });

  it("keeps only HTTPS state for the chosen host", () => {
    const cookie = { name: "sid", value: "test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" as const };
    const filtered = siteStorage({ cookies: [{ ...cookie, domain: ".example.com" }, { ...cookie, domain: "foreign.net" }], origins: [{ origin: "http://forms.example.com", localStorage: [] }, { origin: "https://forms.example.com", localStorage: [] }] }, "forms.example.com");
    expect(filtered.cookies.map(item => item.domain)).toEqual(["forms.example.com"]);
    expect(filtered.origins.map(item => item.origin)).toEqual(["https://forms.example.com"]);
  });
});
