import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: path.resolve(__dirname),
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist', 'data'],
    environment: 'node',
  },
  resolve: {
    extensions: ['.ts', '.js', '.mjs', '.json'],
    conditions: ['node'],
  },
});
