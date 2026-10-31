import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served by platform-api at /portal (behind oauth2-proxy on portal.<base_domain>).
// `npm run dev` proxies /mcp to a local platform-api (npm run dev in the repo
// root) with a bearer token from scripts/get-caller-token.sh in
// LAUNCHPAD_TOKEN, since there's no oauth2-proxy locally.
export default defineConfig({
  base: "/portal/",
  plugins: [react()],
  server: {
    proxy: {
      "/mcp": {
        target: "http://localhost:3000",
        headers: process.env.LAUNCHPAD_TOKEN ? { Authorization: `Bearer ${process.env.LAUNCHPAD_TOKEN}` } : {},
      },
    },
  },
});
