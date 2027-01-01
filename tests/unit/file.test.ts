import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, afterEach } from 'vitest';
import { createFileLogger } from '../../src/log/file.ts';

let tmpDir: string;

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('createFileLogger', () => {
  it('creates the log directory and writes header + appended lines', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sync-fluent-logs-'));
    const logger = createFileLogger(tmpDir, 'check', 42);

    expect(logger.path).toContain('check-42-');
    expect(logger.path).toMatch(/\.log$/);

    const header = readFileSync(logger.path, 'utf8');
    expect(header).toContain('# sync-fluent processing log');
    expect(header).toContain('command: check');
    expect(header).toContain('runId: 42');
    expect(header).toContain('# started:');

    logger.write('[14:45:30] INFO [tables] created table public.ss009\n');
    logger.end();

    const content = readFileSync(logger.path, 'utf8');
    expect(content).toContain('[14:45:30] INFO [tables] created table public.ss009');
  });

  it('creates nested directories recursively', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sync-fluent-logs-'));
    const nested = join(tmpDir, 'nested', 'deep');
    const logger = createFileLogger(nested, 'run', 7);
    expect(logger.path).toContain(`nested${sep}deep${sep}run-7-`);
    logger.end();
  });
});
