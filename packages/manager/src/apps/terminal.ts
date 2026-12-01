import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ContainerRuntime } from "../runtime/index.js";

/** An interactive shell in an app container. */
export interface Terminal {
  /** Raw terminal bytes both ways. Ends when the shell exits. */
  stream: Duplex;
  resize(cols: number, rows: number): Promise<void>;
  /** Resolves with the shell's exit code once it has exited. */
  exitCode(): Promise<number>;
  /** End the shell (HUP, then KILL) and the stream. Safe to call more than once. */
  close(): Promise<void>;
}

export const TERMINAL_CWD = "/app/src";

/**
 * Closing the attach connection does not end a Podman exec session: the
 * process keeps running with nobody attached. So the shell records its PID
 * (`exec` keeps it) and `close()` signals it with a second exec.
 */
export async function openTerminal(runtime: ContainerRuntime, container: string): Promise<Terminal> {
  const pidFile = `/tmp/toolchest-term-${randomBytes(9).toString("hex")}.pid`;
  const tty = await runtime.execTty(container, ["sh", "-c", `echo $$ > ${pidFile}; exec bash -l`], {
    env: { TERM: "xterm-256color" },
    cwd: TERMINAL_CWD,
  });

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      const script =
        `p=$(cat ${pidFile} 2>/dev/null) || exit 0; rm -f ${pidFile}; kill -HUP "$p" 2>/dev/null; ` +
        `for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || exit 0; sleep 0.2; done; kill -KILL "$p" 2>/dev/null; exit 0`;
      await runtime.exec(container, ["sh", "-c", script], { timeoutMs: 10_000 }).catch((err: unknown) => {
        // The container may have stopped, which ends the shell anyway.
        console.warn(`[manager] could not end terminal in ${container}: ${(err as Error).message}`);
      });
      tty.stream.destroy();
    })());

  return {
    stream: tty.stream,
    resize: (cols, rows) => runtime.resizeExec(tty.execId, cols, rows),
    exitCode: () => tty.exitCode(),
    close,
  };
}
