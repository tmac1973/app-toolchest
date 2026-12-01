# Phase 03 — Container runtime interface and Podman backend

**Depends on:** 01 · **Enables:** 05 (template image build test), 06 (app lifecycle), 10 (exec), 12 (terminal)

## Goal
A `ContainerRuntime` interface and a Podman implementation that talks to the rootless Podman REST (libpod) API over its unix socket. Everything the manager does to containers goes through this interface, so a Docker backend can be added later without touching callers.

## Files touched
- `packages/manager/src/runtime/types.ts` — `ContainerRuntime` interface and types: `buildImage(contextDir, tag, onLog)`, `imageExists(tag)`, `createContainer(spec)`, `start(name)`, `stop(name, timeoutSec)`, `remove(name)`, `inspect(name)` → `{ state, startedAt, exitCode, ports }`, `logs(name, { since, tail, follow })` → async iterable of lines, `exec(name, cmd, { tty, stdin, env, cwd })` → `{ stdout, stderr, exitCode }`, or `{ execId, stream }` (duplex) when `tty`, `resizeExec(execId, cols, rows)`.
- `ContainerSpec`: `name`, `image`, `env`, `binds: { hostPath, containerPath, readOnly }[]`, `ports: { hostIp, hostPort, containerPort }[]`, `memoryMb`, `cpus`, `labels`.
- `packages/manager/src/runtime/podman/client.ts` — minimal HTTP client on `undici` with `socketPath`; base path `/v5.0.0/libpod`; JSON helpers; error type `RuntimeError { status, message }`.
- `packages/manager/src/runtime/podman/podman-runtime.ts` — implements the interface. Build uses `POST /build` with a tar of the context (`tar-stream`). Logs and exec decode the Docker multiplexed stream framing (8-byte headers) when not `tty`.
- `packages/manager/src/runtime/podman/demux.ts` + `demux.test.ts` — stream framing decoder.
- `packages/manager/src/runtime/index.ts` — `createRuntime(config)` returns `PodmanRuntime` (only backend in MVP).
- `packages/manager/src/runtime/podman-runtime.podman.test.ts` — integration tests against real Podman using `docker.io/library/alpine:3.22`.

## Steps
1. Write the interface first; keep Podman-specific details (libpod paths, `userns`) out of it.
2. All containers are created with label `io.toolchest.managed=true` and `io.toolchest.app=<name>`, `--userns` default (rootless: container root maps to the owner's UID, so bind-mounted files stay owned by the owner on the host).
3. Port bindings always use `hostIp: 127.0.0.1`.
4. Resource limits: map `memoryMb` and `cpus` to libpod `resource_limits`.
5. Implement `exec` via `POST /containers/{name}/exec` then `POST /exec/{id}/start`; `cwd` maps to libpod `WorkingDir`. TTY mode returns the exec id and the hijacked socket as a duplex stream.
6. Implement `logs` with `follow` support as an async iterator that ends on abort signal.

## Build gate
- `pnpm gate`

## Test plan
- Unit: demux decodes interleaved stdout/stderr frames and partial chunks.
- Podman integration (alpine): create with a bind mount and a published loopback port, start, `inspect` shows `running`, `exec echo hi` returns `hi` / exit 0, `exec sh -c 'exit 3'` returns exit 3, `logs` returns lines written by the container, a file the container writes in the bind mount is owned by the host user, `stop` and `remove` succeed, `buildImage` builds a two-line Containerfile and `imageExists` returns true.
- All test containers use a `tc-test-` name prefix and an `afterAll` cleanup.

## Commit
`feat(manager): container runtime interface with rootless Podman backend`

## Rollback
Revert the commit. Remove leftover test containers with `podman rm -f $(podman ps -aq --filter label=io.toolchest.managed=true)`.
