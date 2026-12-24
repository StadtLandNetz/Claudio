import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { mergeZips } from "./trace/zip.js";

/**
 * Records the run as trace.zip. A trace holds every typed value and request body, and everyone with
 * read access to the repository can download it, so nothing is recorded during a login. The trace is
 * stopped for that, not only its chunk: Playwright copies the requests of a run into each later chunk.
 */
export class TraceRecorder {
  private readonly parts: string[] = [];
  private recording = false;
  private finished = false;

  constructor(
    private readonly context: BrowserContext,
    private readonly runDir: string,
  ) {}

  /** Best effort, like everything here: a run does not fail over its trace. */
  async start(): Promise<void> {
    if (this.recording || this.finished) return;
    this.recording = await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false }).then(
      () => true,
      () => false,
    );
  }

  async pausedDuring<T>(work: () => Promise<T>): Promise<T> {
    await this.stop();
    try {
      return await work();
    } finally {
      await this.start();
    }
  }

  async finish(): Promise<void> {
    this.finished = true;
    await this.stop();
    const target = join(this.runDir, "trace.zip");
    if (this.parts.length === 1) await rename(this.parts[0]!, target);
    else if (this.parts.length) {
      // trace.trace, trace.network and trace.stacks belong together: the viewer matches them by name.
      await mergeZips(this.parts, target, (name, part) => name.replace(/^trace(?=\.)/, String(part)));
      await Promise.all(this.parts.map((path) => rm(path, { force: true })));
    }
  }

  private async stop(): Promise<void> {
    if (!this.recording) return;
    this.recording = false;
    const path = join(this.runDir, `trace-${this.parts.length}.zip`);
    await this.context.tracing.stop({ path }).then(
      () => this.parts.push(path),
      () => undefined,
    );
  }
}
