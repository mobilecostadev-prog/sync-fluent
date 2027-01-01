#!/usr/bin/env node
import { createServer } from 'node:http';
import { prisma } from './prisma.js';
import { maskUrl, PACKAGE_ROOT } from './config.js';
import { join } from 'node:path';

const PORT = Number(process.env.SYNC_FLUENT_API_PORT ?? 3333);
const HOST = process.env.SYNC_FLUENT_API_HOST ?? '127.0.0.1';
const FRONTEND_PATH = join(PACKAGE_ROOT, 'frontend', 'index.html');

interface RouteParams {
  [key: string]: string;
}

function parseUrl(reqUrl: string): { pathname: string; searchParams: URLSearchParams } {
  const u = new URL(reqUrl, `http://${HOST}`);
  return { pathname: u.pathname, searchParams: u.searchParams };
}

function json(res: any, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(buf);
}

function notFound(res: any): void {
  json(res, 404, { error: 'Not found' });
}

function badRequest(res: any, message: string): void {
  json(res, 400, { error: message });
}

function fmtDate(d: Date | null | undefined): string | null {
  if (!d) return null;
  return d.toISOString();
}

function parseRunRow(run: {
  id: number;
  command: string;
  status: string;
  dryRun: boolean;
  startedAt: Date;
  finishedAt: Date | null;
  paramsJson: string | null;
  summaryJson: string | null;
  error: string | null;
  _count?: { events: number };
}): any {
  return {
    id: run.id,
    command: run.command,
    status: run.status,
    dryRun: run.dryRun,
    startedAt: fmtDate(run.startedAt),
    finishedAt: fmtDate(run.finishedAt),
    params: run.paramsJson ? JSON.parse(run.paramsJson) : null,
    summary: run.summaryJson ? JSON.parse(run.summaryJson) : null,
    error: run.error,
    eventsCount: run._count?.events ?? null,
  };
}

function parseEventRow(ev: {
  id: number;
  runId: number;
  ts: Date;
  stage: string;
  level: string;
  objectType: string | null;
  objectName: string | null;
  message: string;
  sql: string | null;
  error: string | null;
  durationMs: number | null;
}): any {
  return {
    id: ev.id,
    runId: ev.runId,
    ts: fmtDate(ev.ts),
    stage: ev.stage,
    level: ev.level,
    objectType: ev.objectType,
    objectName: ev.objectName,
    message: ev.message,
    sql: ev.sql,
    error: ev.error,
    durationMs: ev.durationMs,
  };
}

async function handleRunsList(searchParams: URLSearchParams): Promise<any> {
  const limit = Math.min(Math.max(Number(searchParams.get('limit') ?? '20'), 1), 200);
  const page = Math.max(Number(searchParams.get('page') ?? '1'), 1);
  const offset = (page - 1) * limit;
  const status = searchParams.get('status') ?? undefined;
  const command = searchParams.get('command') ?? undefined;
  const search = searchParams.get('search') ?? undefined;

  const where: any = {};
  if (status) where.status = status;
  if (command) where.command = command;
  if (search) {
    where.OR = [
      { command: { contains: search } },
      { error: { contains: search } },
    ];
  }

  const [runs, total] = await Promise.all([
    prisma.run.findMany({
      where,
      orderBy: { id: 'desc' },
      take: limit,
      skip: offset,
      include: { _count: { select: { events: true } } },
    }),
    prisma.run.count({ where }),
  ]);

  return {
    data: runs.map(parseRunRow),
    meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

async function handleRunDetail(runId: number): Promise<any> {
  const run = await prisma.run.findUnique({
    where: { id: runId },
    include: { _count: { select: { events: true } } },
  });
  if (!run) return null;
  return parseRunRow(run);
}

async function handleRunEvents(
  runId: number,
  searchParams: URLSearchParams,
): Promise<any> {
  const limit = Math.min(Math.max(Number(searchParams.get('limit') ?? '100'), 1), 500);
  const level = searchParams.get('level') ?? undefined;
  const stage = searchParams.get('stage') ?? undefined;
  const search = searchParams.get('search') ?? undefined;

  const where: any = { runId };
  if (level) where.level = level;
  if (stage) where.stage = stage;
  if (search) {
    where.OR = [{ message: { contains: search } }, { objectName: { contains: search } }];
  }

  const events = await prisma.event.findMany({
    where,
    orderBy: { id: 'asc' },
    take: limit,
  });

  return { data: events.map(parseEventRow), meta: { limit } };
}

async function handleEventsList(searchParams: URLSearchParams): Promise<any> {
  const limit = Math.min(Math.max(Number(searchParams.get('limit') ?? '50'), 1), 500);
  const runId = searchParams.get('runId') ? Number(searchParams.get('runId')) : undefined;
  const stage = searchParams.get('stage') ?? undefined;
  const level = searchParams.get('level') ?? undefined;
  const search = searchParams.get('search') ?? undefined;

  const where: any = {};
  if (runId) where.runId = runId;
  if (stage) where.stage = stage;
  if (level) where.level = level;
  if (search) {
    where.OR = [{ message: { contains: search } }, { objectName: { contains: search } }];
  }

  const [events, total] = await Promise.all([
    prisma.event.findMany({
      where,
      orderBy: { id: 'desc' },
      take: limit,
      include: { run: { select: { id: true, command: true, status: true } } },
    }),
    prisma.event.count({ where }),
  ]);

  return {
    data: events.map((ev) => ({
      ...parseEventRow(ev),
      run: ev.run ? { id: ev.run.id, command: ev.run.command, status: ev.run.status } : null,
    })),
    meta: { total, limit },
  };
}

function extractId(pathname: string, prefix: string): number | null {
  const seg = pathname.slice(prefix.length).split('/').filter(Boolean);
  if (seg.length !== 1) return null;
  const id = Number.parseInt(seg[0], 10);
  return Number.isFinite(id) ? id : null;
}

async function serveFrontend(res: any): Promise<void> {
  try {
    const fs = await import('node:fs/promises');
    const html = await fs.readFile(FRONTEND_PATH, 'utf8');
    const buf = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(buf.length),
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Frontend not found');
  }
}

const server = createServer(async (req, res) => {
  const { pathname, searchParams } = parseUrl(req.url ?? '/');

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  if (req.method !== 'GET') {
    badRequest(res, 'Method not supported');
    return;
  }

  try {
    // Static frontend
    if (pathname === '/' || pathname === '/app' || pathname === '/index.html') {
      await serveFrontend(res);
      return;
    }

    // API: list runs
    if (pathname === '/api/runs') {
      json(res, 200, await handleRunsList(searchParams));
      return;
    }

    // API: run detail / run events
    const runDetailMatch = /^\/api\/runs\/(\d+)$/.exec(pathname);
    if (runDetailMatch) {
      const runId = Number.parseInt(runDetailMatch[1], 10);
      const run = await handleRunDetail(runId);
      if (!run) {
        notFound(res);
        return;
      }
      // If ?events=1, include events inline
      if (searchParams.get('events') === '1') {
        const events = await handleRunEvents(runId, searchParams);
        json(res, 200, { ...run, events });
      } else {
        json(res, 200, run);
      }
      return;
    }

    const runEventsMatch = /^\/api\/runs\/(\d+)\/events$/.exec(pathname);
    if (runEventsMatch) {
      const runId = Number.parseInt(runEventsMatch[1], 10);
      json(res, 200, await handleRunEvents(runId, searchParams));
      return;
    }

    // API: events list
    if (pathname === '/api/events') {
      json(res, 200, await handleEventsList(searchParams));
      return;
    }

    // API: health
    if (pathname === '/api/health') {
      await prisma.$queryRaw`SELECT 1`;
      json(res, 200, { status: 'ok', database: 'sqlite' });
      return;
    }

    notFound(res);
  } catch (err) {
    console.error(err);
    json(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(
    `sync-fluent API listening on http://${HOST}:${PORT}\nFrontend: http://${HOST}:${PORT}/app\n`,
  );
});

process.on('SIGINT', async () => {
  server.close();
  await prisma.$disconnect().catch(() => undefined);
  process.exit(0);
});
