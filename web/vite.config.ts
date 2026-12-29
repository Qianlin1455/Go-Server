import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  base: '/app/',
  plugins: [react()],
  // React 19 supplies the compiler cache used by React Flow directly.
  resolve: { alias: { 'react-compiler-runtime': 'react/compiler-runtime' } },
  server: {
    proxy: { '/api': { target: process.env.GO_SERVER_API || 'http://127.0.0.1:8080' } },
    fs: { allow: ['.', resolve(import.meta.dirname, '../docs/Go-Server-v2.0-trace-demo.json')] },
  },
  test: { include: ['tests/**/*.test.ts'] },
})
