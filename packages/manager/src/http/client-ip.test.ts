import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { clientIp, useClientIp } from "./client-ip.js";
import type { AppEnv } from "./context.js";

/** What Hono and Express make of the same request. */
async function seen(headers: Record<string, string>, peer?: string): Promise<string[]> {
  const hono = new Hono<AppEnv>().get("*", (c) => c.text(clientIp(c)));
  const ex = express();
  ex.set("trust proxy", "loopback");
  ex.use((req, res) => {
    useClientIp(req);
    res.send(req.ip);
  });
  const listener = getRequestListener(hono.fetch);
  const server = createServer((req, res) => {
    if (peer) Object.defineProperty(req.socket, "remoteAddress", { value: peer });
    if (req.url === "/express") ex(req, res);
    else void listener(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await Promise.all(["/hono", "/express"].map(async (p) => (await fetch(url + p, { headers: { ...headers, connection: "close" } })).text()));
  } finally {
    server.close();
  }
}

describe("the client's address", () => {
  it("is what the host Caddy says, not what the client claims", async () => {
    expect(await seen({ "x-toolchest-client-ip": "192.168.1.9", "x-forwarded-for": "6.6.6.6" })).toEqual(["192.168.1.9", "192.168.1.9"]);
  });

  it("is the peer without the header", async () => {
    expect(await seen({ "x-forwarded-for": "6.6.6.6" })).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  it("is the peer when the request did not come through Caddy", async () => {
    expect(await seen({ "x-toolchest-client-ip": "6.6.6.6", "x-forwarded-for": "6.6.6.6" }, "192.168.1.7")).toEqual(["192.168.1.7", "192.168.1.7"]);
  });
});
