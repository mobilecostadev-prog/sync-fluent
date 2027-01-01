import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PACKAGE_ROOT } from './config.js';

// Garante que o diretório do banco de controle local (SQLite/Prisma) exista
// antes da primeira consulta. O caminho é resolvido relativo a prisma/schema.prisma,
// ou seja <root>/data/, conforme documentado em .env.example e README.
mkdirSync(join(PACKAGE_ROOT, 'data'), { recursive: true });

export const prisma = new PrismaClient({
  log: process.env.PRISMA_LOG === '1' ? ['warn', 'error'] : ['error'],
});
