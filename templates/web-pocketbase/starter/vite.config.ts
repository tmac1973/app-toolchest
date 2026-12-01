import { defineConfig } from "vite";

// The app runs behind App Toolchest's Caddy at http://<app>-preview.localhost:<port>.
// PocketBase listens inside the container on 127.0.0.1:8090.
export default defineConfig({
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: true,
    hmr: { clientPort: Number(process.env.TC_PUBLIC_PORT ?? 8080) },
    proxy: {
      "/api": "http://127.0.0.1:8090",
      "^/_(/|$)": "http://127.0.0.1:8090",
    },
  },
});
