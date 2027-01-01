import type { PrismaClient } from '@prisma/client';
import type { LogLevel } from './config.js';
import { truncateSql } from './identifier.js';
import { createFileLogger, type FileLogger } from './log/file.js';

export type EventLevel = 'debug' | 'info' | 'success' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const EVENT_WEIGHT: Record<EventLevel, number> = {
  debug: 0,
  info: 1,
  success: 1,
  warn: 2,
  error: 3,
};

export interface EventInput {
  stage: string;
  level?: EventLevel;
  objectType?: string | null;
  objectName?: string | null;
  message: string;
  sql?: string | null;
  error?: string | null;
  durationMs?: number | null;
  /** When false the event is only printed, not persisted. */
  persist?: boolean;
}

export interface RunLoggerOptions {
  level?: LogLevel;
  /** When true all events are only written to the console (used by `status`). */
  silentDb?: boolean;
  /** When set, every event is also appended to a log file under this directory
   *  (relative to PACKAGE_ROOT). One file per run is created. */
  logDir?: string;
}

/**
 * Writes structured progress to stdout/stderr, persists every event in the
 * local SQLite control-plane database (Prisma) linked to a Run row, and — when
 * `logDir` is configured — appends every event to a processing log file under
 * `<PACKAGE_ROOT>/<logDir>/`.
 */
export class RunLogger {
  private readonly level: LogLevel;
  private readonly silentDb: boolean;
  currentStage = 'init';
  private readonly file?: FileLogger;

  constructor(
    private readonly prisma: PrismaClient,
    public readonly runId: number | null,
    opts: RunLoggerOptions = {},
  ) {
    this.level = opts.level ?? 'info';
    this.silentDb = opts.silentDb ?? false;
    if (opts.logDir && this.runId !== null) {
      this.file = createFileLogger(opts.logDir, `run-${this.runId}`, this.runId);
    }
  }

  stage(stage: string): void {
    this.currentStage = stage;
  }

  async event(input: EventInput): Promise<void> {
    const level = input.level ?? 'info';
    const stage = input.stage ?? this.currentStage;
    const sql = input.sql ? truncateSql(input.sql) : null;

    if (LEVEL_WEIGHT[level as LogLevel] >= LEVEL_WEIGHT[this.level] && level !== 'success') {
      this.print(level, stage, input);
    } else if (level === 'success' && LEVEL_WEIGHT['info'] >= LEVEL_WEIGHT[this.level]) {
      this.print(level, stage, input);
    }

    const line = this.formatLine(level, stage, input);
    if (this.file) this.file.write(line + '\n');

    if (this.silentDb || this.runId === null || input.persist === false) return;
    try {
      await this.prisma.event.create({
        data: {
          runId: this.runId,
          stage,
          level,
          objectType: input.objectType ?? null,
          objectName: input.objectName ?? null,
          message: input.message,
          sql,
          error: input.error ?? null,
          durationMs: input.durationMs ?? null,
        },
      });
    } catch (err) {
      // Never let logging break the sync itself.
      process.stderr.write(
        `[logger] failed to persist event: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** Closes the processing log file, if one was opened. Safe to call multiple times. */
  close(): void {
    this.file?.end();
  }

  debug(stage: string, message: string, extra: Partial<EventInput> = {}): Promise<void> {
    return this.event({ ...extra, stage, level: 'debug', message });
  }

  info(stage: string, message: string, extra: Partial<EventInput> = {}): Promise<void> {
    return this.event({ ...extra, stage, level: 'info', message });
  }

  success(stage: string, message: string, extra: Partial<EventInput> = {}): Promise<void> {
    return this.event({ ...extra, stage, level: 'success', message });
  }

  warn(stage: string, message: string, extra: Partial<EventInput> = {}): Promise<void> {
    return this.event({ ...extra, stage, level: 'warn', message });
  }

  error(stage: string, message: string, extra: Partial<EventInput> = {}): Promise<void> {
    return this.event({ ...extra, stage, level: 'error', message });
  }

  private print(level: EventLevel, stage: string, input: EventInput): void {
    const line = this.formatLine(level, stage, input);
    if (level === 'error' || level === 'warn') process.stderr.write(line);
    else process.stdout.write(line);
  }

  /** Builds a single log line (with trailing newline) shared by console and file. */
  formatLine(level: EventLevel, stage: string, input: EventInput): string {
    const ts = new Date().toISOString().slice(11, 19);
    const tag = level === 'success' ? 'OK ' : level.toUpperCase().padEnd(5).slice(0, 5);
    const target = [input.objectType, input.objectName].filter(Boolean).join(' ');
    const suffix = input.error ? ` :: ${firstLine(input.error)}` : '';
    const dur = input.durationMs != null ? ` (${input.durationMs}ms)` : '';
    return `[${ts}] ${tag} [${stage}] ${input.message}${target ? ` [${target}]` : ''}${dur}${suffix}\n`;
  }
}

function firstLine(text: string): string {
  const idx = text.indexOf('\n');
  const line = idx === -1 ? text : text.slice(0, idx);
  return line.length > 400 ? `${line.slice(0, 400)}...` : line;
}

export async function startRun(
  prisma: PrismaClient,
  command: string,
  params: unknown,
  dryRun: boolean,
  level: LogLevel = 'info',
  logDir?: string,
): Promise<{ runId: number; logger: RunLogger }> {
  const run = await prisma.run.create({
    data: {
      command,
      dryRun,
      status: 'running',
      paramsJson: JSON.stringify(params),
    },
  });
  const logger = new RunLogger(prisma, run.id, { level, logDir });
  return { runId: run.id, logger };
}

export async function finishRun(
  prisma: PrismaClient,
  runId: number,
  status: 'success' | 'failed' | 'dry_run',
  summary: unknown,
  error?: string,
): Promise<void> {
  await prisma.run.update({
    where: { id: runId },
    data: {
      status,
      finishedAt: new Date(),
      summaryJson: JSON.stringify(summary),
      error: error ?? null,
    },
  });
}
