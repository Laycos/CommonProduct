import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LabelPreview } from "../src/react/index.js";

describe("react bindings", () => {
  it("LabelPreview renders an escaped SVG label (SSR-safe)", () => {
    const html = renderToString(createElement(LabelPreview, { data: { name: "Filtre <A12>", sku: "F-A12", code: "5901234123457", price: "12.50", currency: "€" }, template: "shelf70x35" }));
    expect(html).toContain("<svg");
    expect(html).toContain("Filtre &lt;A12&gt;");
    expect(html).toContain('width="70mm"');
  });
});
