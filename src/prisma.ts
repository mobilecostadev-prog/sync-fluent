import { PrismaClient } from '@prisma/client';
import './config.js';

export const prisma = new PrismaClient({
  log: process.env.PRISMA_LOG === '1' ? ['warn', 'error'] : ['error'],
});
