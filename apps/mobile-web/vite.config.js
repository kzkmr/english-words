import { defineConfig } from 'vite';

export default defineConfig({
  // 相対パスにより GitHub Pages (https://<user>.github.io/<repo>/) でもルートでも動作
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
