import fs from "node:fs";
import net from "node:net";
import type { Job, JobResult } from "./executor.ts";

/** Whatever plays jobs: an `Executor` in a game process. */
export interface JobRunner {
  run(job: Job): Promise<JobResult>;
}

/** How long a job may be out before it is handed out again, as when the process playing it has stopped. */
const JOB_TIMEOUT = 120_000;
/** How long a process waits for the search's socket, which covers the search's own start. */
const CONNECT_TIMEOUT = 300_000;

/** What a process sends with each request for a job: the result of its last job, or why that job failed. */
interface Report {
  worker: number;
  result?: JobResult;
  error?: string;
}

/**
 * Hands out the search's jobs to the processes that play them, the search's own process included, and collects the
 * results. A job that is out for too long is handed out again, and whichever result comes back first is kept.
 */
export class WorkQueue {
  private readonly queued: Job[] = [];
  private readonly outstanding = new Map<number, number>();
  private readonly waiting: ((job: Job | null) => void)[] = [];
  /** The jobs of the current batch without a result yet. */
  private readonly pending = new Map<number, Job>();
  private results = new Map<number, JobResult>();
  private onResult: (result: JobResult, worker: number) => void = () => {};
  private settle: ((error?: Error) => void) | undefined;
  private failure: Error | undefined;
  private closed = false;
  private readonly jobTimeout: number;
  private readonly expiryCheck: NodeJS.Timeout;

  constructor(jobTimeout = JOB_TIMEOUT) {
    this.jobTimeout = jobTimeout;
    this.expiryCheck = setInterval(() => this.requeueExpired(), Math.min(5_000, jobTimeout / 4));
    this.expiryCheck.unref();
  }

  /**
   * Play the jobs, here and in the processes that ask for them, and return the results in the jobs' order.
   * `onResult` sees each result as it comes in, with the number of the process that played it, 0 for this one.
   */
  public async runAll(
    jobs: readonly Job[],
    executor: JobRunner,
    onResult: (result: JobResult, worker: number) => void,
  ): Promise<JobResult[]> {
    if (this.failure) {
      throw this.failure;
    }
    if (jobs.length === 0) {
      return [];
    }
    this.results = new Map();
    this.onResult = onResult;
    let done = false;
    const finished = new Promise<void>((resolve, reject) => {
      this.settle = error => {
        done = true;
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
    });
    finished.catch(() => {});
    for (const job of jobs) {
      this.pending.set(job.id, job);
    }
    this.queued.push(...jobs);
    this.handOut();
    while (!done) {
      const job = this.takeNow();
      if (job) {
        try {
          this.complete(await executor.run(job), 0);
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        }
        continue;
      }
      // The rest are out in other processes; wait for them, and take back any that run out of time.
      await Promise.race([finished.catch(() => {}), new Promise(resolve => setTimeout(resolve, 1_000))]);
    }
    await finished;
    return jobs.map(job => this.results.get(job.id)!);
  }

  /** The next job for another process, once there is one, or `null` once the search is over. */
  public take(): Promise<Job | null> {
    const job = this.takeNow();
    if (job || this.closed) {
      return Promise.resolve(job ?? null);
    }
    return new Promise(resolve => this.waiting.push(resolve));
  }

  /** Put back a job that could not be delivered, to be handed out next. */
  public giveBack(job: Job): void {
    if (this.outstanding.delete(job.id) && this.pending.has(job.id)) {
      this.queued.unshift(job);
      this.handOut();
    }
  }

  /** Keep a job's result from the given process, unless another process already returned one. */
  public complete(result: JobResult, worker: number): void {
    if (!this.pending.delete(result.id)) {
      return;
    }
    this.outstanding.delete(result.id);
    const queuedIndex = this.queued.findIndex(job => job.id === result.id);
    if (queuedIndex !== -1) {
      this.queued.splice(queuedIndex, 1);
    }
    this.results.set(result.id, result);
    this.onResult(result, worker);
    if (this.pending.size === 0) {
      this.settle?.();
    }
  }

  public fail(error: Error): void {
    this.failure ??= error;
    this.settle?.(this.failure);
  }

  /** End the search for the processes waiting on a job. */
  public close(): void {
    this.closed = true;
    clearInterval(this.expiryCheck);
    this.queued.length = 0;
    for (const resolve of this.waiting.splice(0)) {
      resolve(null);
    }
  }

  private takeNow(): Job | undefined {
    const job = this.queued.shift();
    if (job) {
      this.outstanding.set(job.id, Date.now());
    }
    return job;
  }

  private handOut(): void {
    while (this.waiting.length > 0 && this.queued.length > 0) {
      this.waiting.shift()!(this.takeNow()!);
    }
  }

  private requeueExpired(): void {
    const now = Date.now();
    for (const [id, handedOutAt] of this.outstanding) {
      const job = this.pending.get(id);
      if (now - handedOutAt > this.jobTimeout && job) {
        this.outstanding.delete(id);
        this.queued.push(job);
      }
    }
    this.handOut();
  }
}

/**
 * Serve the queue's jobs at a Unix socket. Each connection carries one report on the sender's last job, and the
 * answer is its next job. `onJoin` is called the first time each process asks.
 */
export async function serveQueue(
  queue: WorkQueue,
  socketPath: string,
  onJoin: (worker: number) => void,
): Promise<net.Server> {
  fs.rmSync(socketPath, { force: true });
  const joined = new Set<number>();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", () => {});
    socket.on("end", async () => {
      const report = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Report;
      if (!joined.has(report.worker)) {
        joined.add(report.worker);
        onJoin(report.worker);
      }
      if (report.error) {
        queue.fail(new Error(`Process ${report.worker}: ${report.error}`));
      } else if (report.result) {
        queue.complete(report.result, report.worker);
      }
      const job = await queue.take();
      if (job && socket.destroyed) {
        queue.giveBack(job);
        return;
      }
      socket.end(JSON.stringify(job));
    });
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  return server;
}

/**
 * Send a report and wait for the next job, over a connection of its own. Plain sockets, since the game's test setup
 * intercepts HTTP requests. A connection closed without an answer means the search is over.
 */
function post(socketPath: string, report: Report): Promise<Job | null> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
    const chunks: Buffer[] = [];
    socket.on("connect", () => socket.end(JSON.stringify(report)));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => {
      const answer = Buffer.concat(chunks).toString("utf8");
      resolve(answer ? (JSON.parse(answer) as Job | null) : null);
    });
    socket.on("error", reject);
  });
}

/**
 * Play jobs from the search at the socket until it is over. Waits for the socket while the search starts, and stops
 * when the socket goes away once the search has ended.
 */
export async function workForQueue(socketPath: string, worker: number, executor: JobRunner): Promise<void> {
  const gaveUpAt = Date.now() + CONNECT_TIMEOUT;
  let report: Report = { worker };
  let connected = false;
  while (true) {
    let job: Job | null;
    try {
      job = await post(socketPath, report);
      connected = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const searchAbsent = code === "ENOENT" || code === "ECONNREFUSED";
      if (searchAbsent && connected) {
        return;
      }
      if (searchAbsent && Date.now() < gaveUpAt) {
        await new Promise(resolve => setTimeout(resolve, 500));
        continue;
      }
      throw error;
    }
    if (job === null) {
      return;
    }
    try {
      report = { worker, result: await executor.run(job) };
    } catch (error) {
      await post(socketPath, { worker, error: error instanceof Error ? error.message : String(error) }).catch(() => {});
      throw error;
    }
  }
}
