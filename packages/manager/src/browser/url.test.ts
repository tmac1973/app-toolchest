import { describe, expect, it } from "vitest";
import { SessionStore } from "./sessions.js";
import { allowedHosts, isAllowedUrl, targetUrl } from "./url.js";

const urls = { preview: "http://shop-preview.localhost:8080", live: "http://shop.localhost:8080" };

describe("targetUrl", () => {
  it("builds URLs on the app's own hosts", () => {
    expect(targetUrl(urls, "preview")).toBe("http://shop-preview.localhost:8080/");
    expect(targetUrl(urls, "live", "/cart?x=1#top")).toBe("http://shop.localhost:8080/cart?x=1#top");
    expect(targetUrl(urls, "preview", "/../../etc")).toBe("http://shop-preview.localhost:8080/etc");
  });

  it("refuses paths that could change the host", () => {
    for (const bad of ["//evil.com/", "evil.com", "http://evil.com/", "/\\evil.com", "", "@evil.com"]) {
      expect(() => targetUrl(urls, "preview", bad), bad).toThrow(/path must/);
    }
  });
});

describe("isAllowedUrl", () => {
  const hosts = allowedHosts(urls);

  it("allows only the app's hosts and inline schemes", () => {
    expect(hosts).toEqual(["shop-preview.localhost:8080", "shop.localhost:8080"]);
    expect(isAllowedUrl("http://shop.localhost:8080/a", hosts)).toBe(true);
    expect(isAllowedUrl("about:blank", hosts)).toBe(true);
    expect(isAllowedUrl("data:text/html,hi", hosts)).toBe(true);
    expect(isAllowedUrl("http://shop.localhost:9999/", hosts)).toBe(false);
    expect(isAllowedUrl("http://other-preview.localhost:8080/", hosts)).toBe(false);
    expect(isAllowedUrl("https://example.com/", hosts)).toBe(false);
    expect(isAllowedUrl("file:///etc/passwd", hosts)).toBe(false);
    expect(isAllowedUrl("not a url", hosts)).toBe(false);
  });
});

describe("SessionStore", () => {
  const state = { cookies: [], origins: [] };

  it("keeps sessions per client, app and name, and expires them after 30 minutes idle", () => {
    let now = 0;
    const store = new SessionStore(() => now);
    store.set("c1", "shop", "alice", state);
    expect(store.get("c1", "shop", "alice")).toBe(state);
    expect(store.get("c2", "shop", "alice")).toBeUndefined();
    expect(store.get("c1", "blog", "alice")).toBeUndefined();
    now = 29 * 60_000;
    expect(store.get("c1", "shop", "alice")).toBe(state);
    now = 31 * 60_000;
    expect(store.get("c1", "shop", "alice")).toBeUndefined();
  });

  it("forgets an app's sessions and caps the total", () => {
    const store = new SessionStore();
    store.set("c1", "shop", "a", state);
    store.set("c1", "blog", "a", state);
    store.forgetApp("shop");
    expect(store.get("c1", "shop", "a")).toBeUndefined();
    expect(store.get("c1", "blog", "a")).toBe(state);
    for (let i = 0; i < 150; i++) store.set("c1", "x", `s${i}`, state);
    expect(store.size).toBe(100);
    expect(store.get("c1", "x", "s149")).toBe(state);
  });
});
