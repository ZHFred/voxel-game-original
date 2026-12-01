import { defineConfig } from 'vite';

// Cross-origin isolation gives high-resolution timers (frame-time statistics) and costs nothing
// here because the app never loads a cross-origin resource.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  worker: { format: 'es' },
  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 6000,
  },
});
