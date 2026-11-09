import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SecretaryMarkdown } from "./SecretaryMarkdown";

describe("Secretary message rendering", () => {
  it("renders Markdown formatting and source links", () => {
    const result = renderToStaticMarkup(<SecretaryMarkdown text={'## Условие\n\n**Показы** и `срок`\n\n- [Источник](https://example.com/rules)\n- Второй пункт\n\n```text\nкод\n```'} />);
    expect(result).toContain("<h4>Условие</h4>"); expect(result).toContain("<strong>Показы</strong>"); expect(result).toContain('href="https://example.com/rules"'); expect(result).toContain("<ul>"); expect(result).toContain("<pre>");
  });
  it("escapes HTML and refuses script/data links", () => {
    const result = renderToStaticMarkup(<SecretaryMarkdown text={'<img src=x onerror=alert(1)> [run](javascript:alert) [data](data:text/html,test)'} />);
    expect(result).not.toContain("<img"); expect(result).not.toContain("href="); expect(result).toContain("&lt;img");
  });
});
