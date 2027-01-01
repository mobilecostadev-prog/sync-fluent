import type { PrismaClient } from '@prisma/client';
import type { LogLevel } from './config.js';
import { truncateSql } from './identifier.js';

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
}

/**
 * Writes structured progress to stdout/stderr and persists every event in the
 * local SQLite control-plane database (Prisma) linked to a Run row.
 */
export class RunLogger {
  private readonly level: LogLevel;
  private readonly silentDb: boolean;
  currentStage = 'init';

  constructor(
    private readonly prisma: PrismaClient,
    public readonly runId: number | null,
    opts: RunLoggerOptions = {},
  ) {
    this.level = opts.level ?? 'info';
    this.silentDb = opts.silentDb ?? false;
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
    const ts = new Date().toISOString().slice(11, 19);
    const tag = level === 'success' ? 'OK ' : level.toUpperCase().padEnd(5).slice(0, 5);
    const target = [input.objectType, input.objectName].filter(Boolean).join(' ');
    const suffix = input.error ? ` :: ${firstLine(input.error)}` : '';
    const dur = input.durationMs != null ? ` (${input.durationMs}ms)` : '';
    const line = `[${ts}] ${tag} [${stage}] ${input.message}${target ? ` [${target}]` : ''}${dur}${suffix}\n`;
    if (level === 'error' || level === 'warn') process.stderr.write(line);
    else process.stdout.write(line);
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
): Promise<{ runId: number; logger: RunLogger }> {
  const run = await prisma.run.create({
    data: {
      command,
      dryRun,
      status: 'running',
      paramsJson: JSON.stringify(params),
    },
  });
  const logger = new RunLogger(prisma, run.id, { level });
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
