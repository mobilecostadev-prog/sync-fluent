import { mkdirSync, appendFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { PACKAGE_ROOT } from '../config.js';

export interface FileLogger {
  /** Path of the log file being written. */
  readonly path: string;
  /** Append a line (with trailing newline) to the log file. */
  write(line: string): void;
  /** Flush and close the underlying stream. (No-op: writes are synchronous.) */
  end(): void;
}

/**
 * Creates a processing log file under `<PACKAGE_ROOT>/<dir>/` (or `<dir>/` when
 * `dir` is absolute). One file per run: `<command>-<runId>-<timestamp>.log`.
 * Writes a header with command/runId/started-at on creation.
 *
 * Writes are synchronous (appendFileSync) so a log line is guaranteed to be
 * durable before the caller continues — useful when the process may exit
 * abruptly.
 */
export function createFileLogger(
  dir: string,
  command: string,
  runId: number,
): FileLogger {
  const logDir = isAbsolute(dir) ? dir : join(PACKAGE_ROOT, dir);
  mkdirSync(logDir, { recursive: true });
  const ts = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .slice(0, 19);
  const fileName = `${command}-${runId}-${ts}.log`;
  const filePath = join(logDir, fileName);

  const header = [
    '# sync-fluent processing log',
    `# command: ${command}`,
    `# runId: ${runId}`,
    `# started: ${new Date().toISOString()}`,
    '#',
    '',
  ].join('\n');
  appendFileSync(filePath, header, { encoding: 'utf8' });

  return {
    path: filePath,
    write(line: string) {
      appendFileSync(filePath, line, { encoding: 'utf8' });
    },
    end() {
      /* writes are synchronous; nothing to flush */
    },
  };
}
