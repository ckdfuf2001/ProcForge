import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// M16-5: 임베드용 단일 진입점 라이브러리. react/react-dom은 번들에 넣지 않는다.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist-lib",
    emptyOutDir: false,
    lib: {
      entry: "src/todo/lib.tsx",
      formats: ["es"],
      fileName: "procforge-todo",
      cssFileName: "procforge-todo",
    },
    rollupOptions: {
      external: ["react", "react-dom", "react/jsx-runtime"],
    },
  },
});
