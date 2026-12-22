import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restoreWorkingTree, takeWorkingTreeSnapshot } from "../workingTreeSnapshot.js";

let root: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args], {
    cwd: root,
    encoding: "utf8",
  }).trim();
const write = (name: string, text: string) => writeFileSync(join(root, name), text);
const read = (name: string) => readFileSync(join(root, name), "utf8");

describe("workingTreeSnapshot", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "snapshot-"));
    git("init", "-q", "-b", "main");
    write(".gitignore", "ignored.txt\n");
    write("a.txt", "committed");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    write("a.txt", "work in progress");
    write("new.txt", "untracked work");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("undoes edits, deletions and new files but keeps the uncommitted work", () => {
    const status = git("status", "--porcelain");
    const snapshot = takeWorkingTreeSnapshot(root);
    write("a.txt", "tampered");
    rmSync(join(root, "new.txt"));
    write("extra.txt", "artifact");
    write("ignored.txt", "kept");

    expect(restoreWorkingTree(root, snapshot)).toEqual(["a.txt", "new.txt"]);

    expect(read("a.txt")).toBe("work in progress");
    expect(read("new.txt")).toBe("untracked work");
    expect(existsSync(join(root, "extra.txt"))).toBe(false);
    expect(read("ignored.txt")).toBe("kept");
    expect(git("status", "--porcelain")).toBe(status);
  });

  it("takes back commits while keeping the uncommitted work", () => {
    const head = git("rev-parse", "HEAD");
    const snapshot = takeWorkingTreeSnapshot(root);
    git("add", "-A");
    git("commit", "-q", "-m", "by the verifier");

    restoreWorkingTree(root, snapshot);

    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(read("a.txt")).toBe("work in progress");
    expect(read("new.txt")).toBe("untracked work");
  });

  it("reports nothing when only new files appeared or nothing changed", () => {
    const snapshot = takeWorkingTreeSnapshot(root);
    expect(restoreWorkingTree(root, snapshot)).toEqual([]);
    write("coverage.txt", "artifact");
    expect(restoreWorkingTree(root, snapshot)).toEqual([]);
    expect(existsSync(join(root, "coverage.txt"))).toBe(false);
  });

  it("does nothing outside a git repository", () => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    const snapshot = takeWorkingTreeSnapshot(root);
    expect(snapshot).toBeNull();
    expect(restoreWorkingTree(root, snapshot)).toEqual([]);
  });
});
