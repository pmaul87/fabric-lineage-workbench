import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  worker: { format: "es" },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/@fluentui/")) return "fluent-ui";
          if (
            id.includes("/node_modules/@xyflow/") ||
            id.includes("/node_modules/dagre/") ||
            id.includes("/node_modules/html-to-image/")
          ) return "lineage-graph";
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/scheduler/")
          ) return "react-vendor";
          return undefined;
        },
      },
    },
  },
});
