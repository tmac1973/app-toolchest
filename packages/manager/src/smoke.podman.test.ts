import { join } from "node:path";
import { Agent, request } from "undici";
import { expect, it } from "vitest";

it("talks to rootless Podman over its API socket", async () => {
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;
  const dispatcher = new Agent({ connect: { socketPath: join(runtimeDir, "podman", "podman.sock") } });
  try {
    const res = await request("http://d/v5.0.0/libpod/info", { dispatcher });
    expect(res.statusCode).toBe(200);
    const info = (await res.body.json()) as { host: { security: { rootless: boolean } } };
    expect(info.host.security.rootless).toBe(true);
  } finally {
    await dispatcher.close();
  }
});
