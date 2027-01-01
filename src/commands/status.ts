import type { PrismaClient } from '@prisma/client';

export interface StatusOptions {
  runId?: number;
  limit?: number;
  errors?: boolean;
  level?: string;
  sql?: boolean;
  json?: boolean;
}

function fmtDate(d: Date | null | undefined): string {
  if (!d) return '-';
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function safeParse(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function summarizeRun(run: { command: string; dryRun: boolean; summaryJson: string | null }): string {
  const s = safeParse(run.summaryJson);
  if (!s) return '';
  if (run.command === 'dictionary:export' && Array.isArray(s.results)) {
    const results = s.results as { status: string }[];
    const failed = results.filter((r) => r.status === 'failed').length;
    return ` tables=${results.length} failed=${failed}`;
  }
  const apply = (s.apply ?? s) as { totals?: { created?: number; planned?: number; skipped?: number; failed?: number; warnings?: number } };
  if (apply?.totals) {
    const t = apply.totals;
    if (run.dryRun) return ` planned=${t.planned ?? 0} skipped=${t.skipped ?? 0} failed=${t.failed ?? 0}`;
    return ` created=${t.created ?? 0} skipped=${t.skipped ?? 0} failed=${t.failed ?? 0} warnings=${t.warnings ?? 0}`;
  }
  return '';
}

export async function runStatus(prisma: PrismaClient, opts: StatusOptions): Promise<void> {
  if (opts.runId !== undefined) {
    const run = await prisma.run.findUnique({ where: { id: opts.runId } });
    if (!run) {
      process.stderr.write(`Run #${opts.runId} was not found.\n`);
      process.exitCode = 1;
      return;
    }
    const limit = opts.limit ?? 200;
    const events = await prisma.event.findMany({
      where: {
        runId: run.id,
        ...(opts.level ? { level: opts.level } : {}),
        ...(opts.errors && !opts.level ? { level: { in: ['warn', 'error'] } } : {}),
      },
      orderBy: { id: 'asc' },
      ...(limit > 0 ? { take: limit } : {}),
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify({ run, events }, null, 2) + '\n');
      return;
    }
    process.stdout.write(
      `Run #${run.id} command=${run.command} status=${run.status} dryRun=${run.dryRun} started=${fmtDate(run.startedAt)} finished=${fmtDate(run.finishedAt)}\n`,
    );
    if (run.paramsJson) process.stdout.write(`params: ${run.paramsJson}\n`);
    if (run.error) process.stdout.write(`error: ${run.error}\n`);
    const summary = safeParse(run.summaryJson);
    if (summary) {
      if (Array.isArray(summary.stages)) {
        for (const st of summary.stages as {
          stage: string;
          created?: number;
          planned?: number;
          skipped?: number;
          failed?: number;
          warnings?: number;
          durationMs?: number;
        }[]) {
          process.stdout.write(
            `  stage ${st.stage}: created=${st.created ?? 0} planned=${st.planned ?? 0} skipped=${st.skipped ?? 0} failed=${st.failed ?? 0} warnings=${st.warnings ?? 0} (${st.durationMs ?? 0}ms)\n`,
          );
        }
      }
      process.stdout.write(`summary: ${JSON.stringify(summary)}\n`);
    }
    if (events.length === 0) {
      process.stdout.write('(no events match the filters)\n');
      return;
    }
    process.stdout.write(`events (${events.length}${limit > 0 ? `, limit ${limit}` : ''}):\n`);
    for (const ev of events) {
      const target = [ev.objectType, ev.objectName].filter(Boolean).join(' ');
      const dur = ev.durationMs != null ? ` (${ev.durationMs}ms)` : '';
      process.stdout.write(
        `  [${fmtDate(ev.ts)}] ${ev.level.toUpperCase().padEnd(7)} [${ev.stage}] ${ev.message}${target ? ` [${target}]` : ''}${dur}\n`,
      );
      if (ev.error) process.stdout.write(`      error: ${ev.error}\n`);
      if (opts.sql && ev.sql) {
        for (const line of ev.sql.split('\n')) process.stdout.write(`      sql| ${line}\n`);
      }
    }
    return;
  }

  const limit = opts.limit ?? 10;
  const runs = await prisma.run.findMany({
    orderBy: { id: 'desc' },
    ...(limit > 0 ? { take: limit } : {}),
    include: { _count: { select: { events: true } } },
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(runs, null, 2) + '\n');
    return;
  }
  if (runs.length === 0) {
    process.stdout.write('No runs recorded yet.\n');
    return;
  }
  for (const run of runs) {
    process.stdout.write(
      `#${run.id} ${fmtDate(run.startedAt)} ${run.status.padEnd(7)} ${run.command}${run.dryRun ? ' (dry-run)' : ''}` +
        ` events=${run._count.events}${summarizeRun(run)}${run.error ? ` error=${run.error.split('\n')[0]}` : ''}\n`,
    );
  }
}
