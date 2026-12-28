import { defineConfig } from "vite";

// The app runs behind App Toolchest's Caddy at http://<app>-preview.localhost:<port>.
export default defineConfig({
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: true,
    hmr: { clientPort: Number(process.env.TC_PUBLIC_PORT ?? 8080) },
  },
});
