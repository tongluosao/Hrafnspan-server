import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';

// 生产同源：Worker 同时发 ./console/dist 静态资源与 /api。
// 开发时 vite 把这两个前缀代理到 wrangler dev（默认 127.0.0.1:8799），所以代码里永远用相对路径。
const BACKEND = 'http://127.0.0.1:8799';

export default defineConfig({
  base: '/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2022',
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: false },
      '/healthz': { target: BACKEND, changeOrigin: false },
    },
  },
  test: {
    environment: 'node',
    // .tsx：页面展示层用 react-dom/server 做渲染断言（不引入 jsdom/testing-library）。
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
