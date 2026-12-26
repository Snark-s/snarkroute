import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Manifestation, manifestationCategoryOptions } from "./Manifestation";

describe("manifestation category composer", () => {
  it("renders the category editor and supports persisted custom labels", () => {
    const html = renderToStaticMarkup(<Manifestation apiBase="http://localhost" active={false} />);
    expect(html).toContain("Новая категория");
    expect(html).toContain("Добавить");
    expect(manifestationCategoryOptions(["exhibitions"])).toEqual([["exhibitions", "exhibitions"]]);
  });
});
