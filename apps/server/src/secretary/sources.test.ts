import { describe, expect, it } from "vitest";
import { publicAddress, publicSourceUrl } from "./sources";

describe("Secretary public source boundary", () => {
  it.each(["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.5", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::ffff:127.0.0.1", "fe80::1", "fc00::1", "2001:db8::1"])("rejects internal/reserved destination %s", address => expect(publicAddress(address)).toBe(false));
  it("accepts global destinations", () => { expect(publicAddress("8.8.8.8")).toBe(true); expect(publicAddress("2606:4700:4700::1111")).toBe(true); });
  it.each(["http://example.com", "https://localhost/a", "https://127.1/a", "https://[::1]/", "https://user:password@example.com", "https://example.com:8769/a", "file:///C:/secret"])("rejects unsafe source %s", url => expect(() => publicSourceUrl(url)).toThrow());
  it("retains public paths and queries while removing fragments", () => expect(publicSourceUrl("https://example.com/rules?a=1#section").href).toBe("https://example.com/rules?a=1"));
});
