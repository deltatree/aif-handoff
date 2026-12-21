import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareProject } from "../projectPrepare.js";

describe("prepareProject", () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "aif-prepare-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("is skipped when no command is configured", () => {
    expect(prepareProject(makeDir(), { command: undefined })).toEqual({ status: "skipped" });
    expect(prepareProject(makeDir(), { command: "  " })).toEqual({ status: "skipped" });
  });

  it("runs the command inside the project root", () => {
    const dir = makeDir();
    const result = prepareProject(dir, { command: "pwd > where.txt" });
    expect(result.status).toBe("ok");
    expect(readFileSync(join(dir, "where.txt"), "utf8").trim()).toBe(dir);
  });

  it("reports a failing command without throwing, with exit code and output tail", () => {
    const result = prepareProject(makeDir(), { command: "echo broken >&2; exit 3" });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" && result.error).toContain("exit 3");
    expect(result.status === "failed" && result.error).toContain("broken");
  });

  it("stops a command that exceeds the timeout", () => {
    const result = prepareProject(makeDir(), { command: "sleep 5", timeoutMs: 200 });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" && result.error).toContain("timed out");
  });

  it("never reads stdin, so curl | bash style commands cannot hang on input", () => {
    const result = prepareProject(makeDir(), { command: "cat", timeoutMs: 2000 });
    expect(result.status).toBe("ok");
  });
});
