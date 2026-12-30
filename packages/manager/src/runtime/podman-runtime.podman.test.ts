import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { createRuntime, MANAGED_LABEL, type LogLine } from "./index.js";

const IMAGE = "docker.io/library/alpine:3.22";
const PREFIX = `tc-test-${process.pid}-`;
const BUILD_TAG = `localhost/toolchest/test-build:${process.pid}`;

const runtime = createRuntime(loadConfig({ env: process.env, configFile: "/nonexistent.toml" }));
const workDir = mkdtempSync(join(tmpdir(), "tc-runtime-"));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

async function collect(iter: AsyncIterable<LogLine>): Promise<LogLine[]> {
  const out: LogLine[] = [];
  for await (const line of iter) out.push(line);
  return out;
}

beforeAll(async () => {
  await runtime.pullImage(IMAGE);
});

afterAll(async () => {
  for (const name of await runtime.list({ [MANAGED_LABEL]: "true" })) {
    if (name.startsWith(PREFIX)) await runtime.remove(name);
  }
  await runtime.removeImage(BUILD_TAG);
  await runtime.close();
  rmSync(workDir, { recursive: true, force: true });
});

describe("PodmanRuntime containers", () => {
  const name = `${PREFIX}main`;
  const mountDir = join(workDir, "mount");
  let hostPort: number;

  beforeAll(async () => {
    mkdirSync(mountDir);
    hostPort = await freePort();
    await runtime.createContainer({
      name,
      image: IMAGE,
      env: { GREETING: "hello-from-env" },
      binds: [{ hostPath: mountDir, containerPath: "/data" }],
      ports: [{ hostIp: "127.0.0.1", hostPort, containerPort: 8000 }],
      memoryMb: 128,
      cpus: 0.5,
      labels: { "io.toolchest.app": "runtime-test" },
      command: [
        "sh",
        "-c",
        'echo "boot line 1"; echo "boot err" >&2; echo "$GREETING"; touch /data/written-by-container; exec sleep 600',
      ],
    });
    await runtime.start(name);
  });

  it("inspects a running container with its port and labels", async () => {
    const info = await runtime.inspect(name);
    expect(info?.state).toBe("running");
    expect(info?.startedAt).toBeInstanceOf(Date);
    expect(info?.ports).toEqual([{ hostIp: "127.0.0.1", hostPort, containerPort: 8000 }]);
    expect(info?.labels[MANAGED_LABEL]).toBe("true");
    expect(info?.labels["io.toolchest.app"]).toBe("runtime-test");
  });

  it("asks for the SELinux label on every mount, without which apps cannot write on Fedora and Rocky Linux", async () => {
    // The label itself only shows where SELinux is enforced. Podman reports the option everywhere, until the first start.
    const created = `${PREFIX}labels`;
    await runtime.createContainer({
      name: created,
      image: IMAGE,
      binds: [
        { hostPath: mountDir, containerPath: "/rw" },
        { hostPath: mountDir, containerPath: "/ro", readOnly: true },
      ],
    });
    const { stdout } = await promisify(execFile)("podman", ["inspect", created, "--format", "{{range .Mounts}}{{.Destination}}={{.Mode}},{{.RW}} {{end}}"]);
    await runtime.remove(created);
    expect(stdout.trim().split(" ").sort()).toEqual(["/ro=z,false", "/rw=z,true"]);
  });

  it("returns null for a missing container", async () => {
    expect(await runtime.inspect(`${PREFIX}does-not-exist`)).toBeNull();
  });

  it("lists containers by label", async () => {
    expect(await runtime.list({ "io.toolchest.app": "runtime-test" })).toEqual([name]);
  });

  it("runs exec and reports output and exit codes", async () => {
    expect(await runtime.exec(name, ["echo", "hi"])).toEqual({ stdout: "hi\n", stderr: "", exitCode: 0 });
    const failed = await runtime.exec(name, ["sh", "-c", "echo oops >&2; exit 3"]);
    expect(failed).toEqual({ stdout: "", stderr: "oops\n", exitCode: 3 });
  });

  it("passes env, cwd and stdin to exec", async () => {
    const res = await runtime.exec(name, ["sh", "-c", 'echo "$FOO $(pwd)"; cat'], {
      env: { FOO: "bar" },
      cwd: "/data",
      stdin: "from-stdin",
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("bar /data\nfrom-stdin");
  });

  it("times out a slow exec", async () => {
    await expect(runtime.exec(name, ["sleep", "5"], { timeoutMs: 300 })).rejects.toThrow(/Timed out/);
  });

  it("reads logs, including stderr and tail", async () => {
    const lines = await collect(runtime.logs(name));
    expect(lines).toContainEqual({ stream: "stdout", text: "boot line 1" });
    expect(lines).toContainEqual({ stream: "stderr", text: "boot err" });
    expect(lines).toContainEqual({ stream: "stdout", text: "hello-from-env" });
    const tail = await collect(runtime.logs(name, { tail: 1 }));
    expect(tail).toHaveLength(1);
  });

  it("follows logs until aborted", async () => {
    const ac = new AbortController();
    const seen: string[] = [];
    const reader = (async () => {
      for await (const line of runtime.logs(name, { follow: true, tail: 0, signal: ac.signal })) {
        seen.push(line.text);
        if (line.text === "late line") ac.abort();
      }
    })();
    // `tail: 0` skips what was written before Podman started to follow, and
    // nothing tells when it does. So write until a line arrives.
    while (!ac.signal.aborted) {
      await runtime.exec(name, ["sh", "-c", "echo 'late line' > /proc/1/fd/1"]);
      await sleep(200);
    }
    await reader;
    expect(seen).toContain("late line");
  });

  it("keeps bind-mounted files owned by the host user", () => {
    const st = statSync(join(mountDir, "written-by-container"));
    expect(st.uid).toBe(process.getuid?.());
  });

  it("runs a TTY exec and resizes it", async () => {
    const tty = await runtime.execTty(name, ["sh"], { env: { TERM: "xterm-256color" } });
    await runtime.resizeExec(tty.execId, 100, 40);
    let output = "";
    tty.stream.on("data", (d: Buffer) => (output += d.toString()));
    tty.stream.write("stty size; echo $((6*7)); exit 5\n");
    expect(await tty.exitCode()).toBe(5);
    expect(output).toContain("40 100");
    expect(output).toContain("42");
    tty.stream.destroy();
  });

  it("stops (idempotently) and removes", async () => {
    await runtime.stop(name, 1);
    expect((await runtime.inspect(name))?.state).toMatch(/exited|stopped/);
    await runtime.stop(name, 1);
    await runtime.remove(name);
    expect(await runtime.inspect(name)).toBeNull();
    await runtime.remove(name);
  });
});

describe("PodmanRuntime images", () => {
  it("builds a Containerfile and finds the image", async () => {
    const ctx = join(workDir, "build-ctx");
    mkdirSync(join(ctx, "sub"), { recursive: true });
    writeFileSync(join(ctx, "Containerfile"), `FROM ${IMAGE}\nCOPY sub/hello.txt /hello.txt\n`);
    writeFileSync(join(ctx, "sub", "hello.txt"), "built\n");
    const logs: string[] = [];
    await runtime.buildImage(ctx, BUILD_TAG, (l) => logs.push(l));
    expect(await runtime.imageExists(BUILD_TAG)).toBe(true);
    expect(logs.join("\n")).toMatch(/COPY/);

    const name = `${PREFIX}built`;
    await runtime.createContainer({ name, image: BUILD_TAG, command: ["cat", "/hello.txt"] });
    await runtime.start(name);
    await new Promise((r) => setTimeout(r, 500));
    const lines = await collect(runtime.logs(name));
    expect(lines.map((l) => l.text)).toContain("built");
  });

  it("reports a failing build", async () => {
    const ctx = join(workDir, "bad-ctx");
    mkdirSync(ctx);
    writeFileSync(join(ctx, "Containerfile"), `FROM ${IMAGE}\nRUN exit 7\n`);
    await expect(runtime.buildImage(ctx, `${BUILD_TAG}-bad`)).rejects.toThrow(/build.*failed/i);
  });

  it("says when an image is missing, and removes images idempotently", async () => {
    expect(await runtime.imageExists("localhost/toolchest/definitely-missing:0")).toBe(false);
    await runtime.removeImage("localhost/toolchest/definitely-missing:0");
  });
});
