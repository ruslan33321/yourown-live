// YourOwn Live Vite configuration (Desktop + LAN TV Receiver + Mobile Remote)
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  base: './',
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
    },
  },
  build: {
    target: ['es2020', 'chrome84'],
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        tv: path.resolve(__dirname, 'tv.html'),
        remote: path.resolve(__dirname, 'remote.html'),
        pad: path.resolve(__dirname, 'pad.html'),
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
