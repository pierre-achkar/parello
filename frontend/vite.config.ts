import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The API serves the build as package data, so it lands inside the Python
// package rather than in frontend/dist.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "../backend/parello/api/static",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
  },
});
