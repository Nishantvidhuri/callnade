import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Backend the dev proxy forwards to. Override with BACKEND_URL in frontend/.env.
  const backend = loadEnv(mode, process.cwd(), '').BACKEND_URL || 'http://localhost:4000';
  return {
  plugins: [react()],
  server: {
    port: 5173,
    host: true, // bind 0.0.0.0 so tunnels can reach it
    allowedHosts: [
      'localhost',
      '.ngrok-free.app',
      '.ngrok.app',
      '.ngrok.io',
      '.trycloudflare.com',
      '.loca.lt',
    ],
    proxy: {
      '/api': { target: backend, changeOrigin: true },
      '/socket.io': {
        target: backend,
        changeOrigin: true,
        ws: true,
      },
    },
  },
};
});
