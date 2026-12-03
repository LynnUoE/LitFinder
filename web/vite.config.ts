import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // 127.0.0.1, not localhost: Node may resolve localhost to ::1, where Flask isn't listening
    proxy: { '/api': { target: 'http://127.0.0.1:5001' } },
  },
  // base stays '/', so /assets/... resolves on nested routes such as /paper?id=...
  build: { outDir: 'dist', emptyOutDir: true },
  test: { environment: 'jsdom', setupFiles: ['./src/test/setup.ts'], restoreMocks: true, css: false },
})
