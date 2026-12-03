import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// The one Node global this file reads; the project has no Node types (tsconfig.json: types)
declare const process: { env: Record<string, string | undefined> }

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // API_TARGET points the proxy at a backend on another local port. The Host header passes
    // through unchanged (no changeOrigin), so Flask sees the page's own origin; a remote,
    // virtual-hosted backend would not match it. 127.0.0.1, not localhost: Node may resolve
    // localhost to ::1, where Flask isn't listening. The proxy streams, so the agent's events pass
    // through one at a time.
    proxy: { '/api': { target: process.env.API_TARGET || 'http://127.0.0.1:5001' } },
  },
  // base stays '/', so /assets/... resolves on nested routes such as /paper?id=...
  build: { outDir: 'dist', emptyOutDir: true },
  // UTC, so the dates and times the tests expect don't depend on the machine's time zone
  test: { environment: 'jsdom', setupFiles: ['./src/test/setup.ts'], restoreMocks: true, css: false, env: { TZ: 'UTC' } },
})
