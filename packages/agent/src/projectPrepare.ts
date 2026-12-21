import { spawnSync } from "node:child_process";

/**
 * Optional per-stage project preparation (AIF_PROJECT_PREPARE_COMMAND).
 *
 * Runs a shell command in the project root before every stage, for example to keep a shared
 * agent methodology up to date (`curl -fsSL …/bootstrap.sh | bash -s -- --yes`).
 * The step is best-effort: a failure never blocks the task, it is reported to the caller,
 * which logs it and writes it to the task activity log so it stays visible.
 */
export interface PrepareProjectOptions {
  command: string | undefined;
  timeoutMs?: number;
}

export type PrepareProjectResult =
  | { status: "skipped" }
  | { status: "ok"; durationMs: number }
  | { status: "failed"; durationMs: number; error: string };

const DEFAULT_TIMEOUT_MS = 180_000;
const OUTPUT_TAIL_CHARS = 400;

export function prepareProject(
  projectRoot: string,
  options: PrepareProjectOptions,
): PrepareProjectResult {
  const command = options.command?.trim();
  if (!command) return { status: "skipped" };

  const startedAt = Date.now();
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    // stdin closed: installers piped through `bash` must never wait for input.
    stdio: ["ignore", "pipe", "pipe"],
    killSignal: "SIGKILL",
  });
  const durationMs = Date.now() - startedAt;
  const tail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().slice(-OUTPUT_TAIL_CHARS);

  if (result.error) {
    const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    const reason = timedOut ? `timed out after ${durationMs}ms` : result.error.message;
    return { status: "failed", durationMs, error: `${reason}${tail ? `: ${tail}` : ""}` };
  }
  if (result.status !== 0) {
    const reason = result.status === null ? `killed by ${result.signal}` : `exit ${result.status}`;
    return { status: "failed", durationMs, error: `${reason}${tail ? `: ${tail}` : ""}` };
  }
  return { status: "ok", durationMs };
}
