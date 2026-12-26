import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as { version: string };

function commitSha(): string {
  // 容器构建里没有 .git，必须靠构建参数注入；与 api/_buildInfo.ts 保持同一优先级。
  if (process.env.COMMIT_SHA) return process.env.COMMIT_SHA.slice(0, 7);
  if (process.env.VERCEL_GIT_COMMIT_SHA) return process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7);
  try {
    return execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  // Windows Documents can be relocated through a junction. Match Vite's root
  // to Node's resolved module paths even when started from the old C: alias.
  root: realpathSync(fileURLToPath(new URL('.', import.meta.url))),
  // 资源基址：默认同源 '/'；配置 ASSET_CDN_BASE 环境变量（如 https://cdn.example.com/）后，
  // 构建产物（JS/CSS/分包）会带上该前缀，从 CDN 分发。注意：fonts.css 里以 /fonts/... 绝对
  // 路径引用的字体不会被此前缀改写，如需字体也走 CDN，需单独把字体传到同一 CDN 并保持路径一致。
  base: process.env.ASSET_CDN_BASE || '/',
  plugins: [
    react(),
    {
      name: 'novora-component-version',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'component-version.json',
          source: JSON.stringify({ version: pkg.version, commit: commitSha(), builtAt: new Date().toISOString() }),
        });
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __COMMIT_SHA__: JSON.stringify(commitSha()),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: { react: ['react', 'react-dom', 'react-router-dom'] },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
});
