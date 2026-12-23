import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface WorkingTreeSnapshot {
  head: string;
  tree: string;
}

/** Runs `use` with a throwaway index, so the project's own index stays untouched. */
function withTemporaryIndex<T>(
  projectRoot: string,
  use: (git: (...args: string[]) => string) => T,
): T {
  const directory = mkdtempSync(join(tmpdir(), "aif-index-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...process.env, GIT_INDEX_FILE: join(directory, "index") },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  try {
    return use(git);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function isGitRepository(projectRoot: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: projectRoot, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Records all project files, including uncommitted work. Null outside a git repository. */
export function takeWorkingTreeSnapshot(projectRoot: string): WorkingTreeSnapshot | null {
  if (!isGitRepository(projectRoot)) return null;
  return withTemporaryIndex(projectRoot, (git) => {
    const head = git("rev-parse", "HEAD");
    git("read-tree", head);
    git("add", "-A");
    return { head, tree: git("write-tree") };
  });
}

/**
 * Copies the recorded project files next to the project, with history but without ignored files
 * (installed packages, build output, runtime data). What only works in the original folder, or
 * only with leftovers of the build, fails there.
 */
export function createVerificationCopy(projectRoot: string, snapshot: WorkingTreeSnapshot): string {
  // Beside the project, because the runtime and its containers only see that folder tree.
  const copy = mkdtempSync(join(dirname(projectRoot), `.verify-${basename(projectRoot)}-`));
  try {
    execFileSync("git", ["clone", "-q", "--no-checkout", projectRoot, copy], { stdio: "pipe" });
    execFileSync("git", ["remote", "remove", "origin"], { cwd: copy, stdio: "pipe" });
    withTemporaryIndex(projectRoot, (git) => {
      git("read-tree", snapshot.tree);
      return git("checkout-index", "-a", `--prefix=${copy}/`);
    });
    execFileSync("git", ["reset", "-q", "--mixed"], { cwd: copy, stdio: "pipe" });
    return copy;
  } catch (err) {
    removeVerificationCopy(copy);
    throw err;
  }
}

/** Returns false when files of a container's own user could not be deleted. */
export function removeVerificationCopy(copy: string): boolean {
  try {
    rmSync(copy, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts the project files back to the snapshot; ignored files are left alone.
 * Returns the files that had been changed or deleted. New files are removed but not
 * reported, because running tests legitimately leaves artifacts behind.
 */
export function restoreWorkingTree(
  projectRoot: string,
  snapshot: WorkingTreeSnapshot | null,
): string[] {
  if (!snapshot) return [];
  return withTemporaryIndex(projectRoot, (git) => {
    git("read-tree", snapshot.tree);
    git("add", "-A");
    const current = git("write-tree");
    let changed: string[] = [];
    if (current !== snapshot.tree) {
      changed = git(
        "diff",
        "--name-only",
        "--no-renames",
        "--diff-filter=a",
        snapshot.tree,
        current,
      )
        .split("\n")
        .filter(Boolean);
      git("read-tree", "--reset", "-u", snapshot.tree);
    }
    if (git("rev-parse", "HEAD") !== snapshot.head) {
      // Only the ref moves back; the files already match the snapshot.
      execFileSync("git", ["reset", "-q", "--mixed", snapshot.head], { cwd: projectRoot });
    }
    return changed;
  });
}
