import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TemplateRegistry } from "../templates/registry.js";
import { render } from "./export.js";

const values = { app: "shop", image: "localhost/shop:abc", arch: "arm64" };

it("keeps the part for a bundle with data, or the one without", () => {
  const text = "a {{app}}\n{{#data}}\nwith\n{{/data}}\n{{^data}}\nwithout\n{{/data}}\nend {{other}}\n";
  expect(render(text, values, true)).toBe("a shop\nwith\nend {{other}}\n");
  expect(render(text, values, false)).toBe("a shop\nwithout\nend {{other}}\n");
});

it.each(new TemplateRegistry().list().map((t) => [t.id, t] as const))("%s: its export files leave no placeholder, and warn about data", (_, t) => {
  for (const file of ["README.md", "compose.yaml"]) {
    const text = readFileSync(join(t.exportDir, file), "utf8");
    for (const withData of t.backend === "none" ? [false] : [true, false]) {
      const out = render(text, values, withData);
      expect(out).not.toMatch(/\{\{|\}\}|\n\n\n/);
      expect(out.includes("./data") || out.includes("password hashes")).toBe(withData);
    }
  }
});
