import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const devApiPort = process.env.DEV_API_PORT || 3457;

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/mpegts.js')) return 'vendor-mpegts';
          if (id.includes('node_modules/hls.js')) return 'vendor-hls';
          if (id.includes('node_modules/react')) return 'vendor-react';
          if (id.includes('node_modules/lucide-react')) return 'vendor-icons';
        },
      },
    },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    strictPort: true,
    proxy: {
      '/api': `http://127.0.0.1:${devApiPort}`,
      '/s4': `http://127.0.0.1:${devApiPort}`,
      '/ws': {
        target: `ws://127.0.0.1:${devApiPort}`,
        ws: true,
      },
    },
  },
});
