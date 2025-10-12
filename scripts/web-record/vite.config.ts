import { defineConfig } from "vite";

export default defineConfig({
    build: {
        lib: {
            entry: "src/main.ts",
            fileName: () => "index.js",
            formats: ["iife"],
            name: "SWRecordScript"
        },
        rollupOptions: {
            output: {
                inlineDynamicImports: true
            },
        },
        emptyOutDir: true,
    },
});
