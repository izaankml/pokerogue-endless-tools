// Places the files in `game/` inside a PokeRogue checkout's tests, where its path aliases and test harness resolve,
// and runs vitest there.

import { type ChildProcess, type StdioOptions, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Copy `game/` into the checkout's `test/tests/scratch/<name>`, run `body` with the copy's path, and remove the copy
 * afterwards, also when the run is stopped with Ctrl-C, which reaches vitest directly. The scratch folder goes too
 * once nothing else is in it, so that a run never removes another run's copy.
 */
export async function withGameCopy<T>(gameRoot: string, name: string, body: (copy: string) => Promise<T>): Promise<T> {
  const scratchDirectory = path.join(gameRoot, "test/tests/scratch");
  const copy = path.join(scratchDirectory, name);
  if (fs.existsSync(copy)) {
    throw new Error(`${copy} already exists; another run may be using it`);
  }
  fs.cpSync(path.join(import.meta.dirname, "game"), copy, { recursive: true });
  const ignoreSignal = () => {};
  process.on("SIGINT", ignoreSignal);
  process.on("SIGTERM", ignoreSignal);
  try {
    return await body(copy);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
    if (fs.existsSync(scratchDirectory) && fs.readdirSync(scratchDirectory).length === 0) {
      fs.rmdirSync(scratchDirectory);
    }
    process.off("SIGINT", ignoreSignal);
    process.off("SIGTERM", ignoreSignal);
  }
}

/** Run vitest in the checkout on the given test files or folders, with extra environment variables. */
export function spawnVitest(
  gameRoot: string,
  targets: readonly string[],
  environment: Record<string, string>,
  stdio: StdioOptions = "inherit",
): ChildProcess {
  return spawn(
    path.join(gameRoot, "node_modules/.bin/vitest"),
    ["run", "--silent=true", ...targets.map(target => path.relative(gameRoot, target))],
    {
      cwd: gameRoot,
      stdio,
      env: {
        ...process.env,
        // A heap limit not far above what a game keeps live has the garbage collected sooner, which keeps the
        // process's resident memory down.
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=2048`.trim(),
        ...environment,
      },
    },
  );
}

/** The exit code of a child process once it ends, 1 for one ended by a signal. */
export function exitCodeOf(child: ChildProcess): Promise<number> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode ?? 1);
  }
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
