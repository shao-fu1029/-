import { defineConfig } from "vite";

export default defineConfig({
    base: "./",
    publicDir: false,
    build: {
        // 只轉譯首頁的 PaddleOCR 模組；歷史／兌換頁保留原本的 classic script。
        rollupOptions: { input: "index.html" }
    }
});
