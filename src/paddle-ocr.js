let enginePromise = null;

function groupRows(items) {
    const tokens = [];
    for (const item of items || []) {
        const text = String(item.text || "").trim();
        const poly = item.poly;
        if (!text || !poly || poly.length < 2) continue;
        const xs = poly.map(point => Number(point[0]));
        const ys = poly.map(point => Number(point[1]));
        const top = Math.min(...ys);
        const bottom = Math.max(...ys);
        tokens.push({
            text,
            conf: Number(item.score || 0) * 100,
            x: Math.min(...xs),
            cy: (top + bottom) / 2,
            height: Math.max(bottom - top, 1)
        });
    }

    tokens.sort((a, b) => a.cy - b.cy || a.x - b.x);
    const rows = [];
    for (const token of tokens) {
        const choices = [];
        for (const row of rows) {
            const delta = Math.abs(token.cy - row.cy);
            const allowance = Math.max(3, Math.min(token.height, row.height) * 0.5);
            if (delta <= allowance) choices.push({ delta, row });
        }
        if (!choices.length) {
            rows.push({ cy: token.cy, height: token.height, tokens: [token] });
            continue;
        }
        const row = choices.sort((a, b) => a.delta - b.delta)[0].row;
        row.tokens.push(token);
        row.cy = row.tokens.reduce((sum, item) => sum + item.cy, 0) / row.tokens.length;
        row.height = row.tokens.reduce((sum, item) => sum + item.height, 0) / row.tokens.length;
    }

    return rows.sort((a, b) => a.cy - b.cy).map(row => {
        const ordered = row.tokens.sort((a, b) => a.x - b.x);
        return {
            text: ordered.map(token => token.text).join(" "),
            conf: ordered.reduce((sum, token) => sum + token.conf, 0) / ordered.length
        };
    });
}

async function getEngine(setStatus) {
    if (!enginePromise) {
        setStatus?.("載入 PP-OCRv5 mobile 模型中…第一次使用需連網下載，請稍候");
        enginePromise = (async function () {
            // 延遲載入 OCR 套件，避免使用者打開首頁時就下載大型模型資源。
            const { PaddleOCR } = await import("@paddleocr/paddleocr-js");
            return PaddleOCR.create({
                lang: "ch",
                ocrVersion: "PP-OCRv5",
                worker: true,
                initialize: false,
                ortOptions: {
                    // 固定使用 WASM，避開部分瀏覽器／顯示卡上的 WebGPU 推論停滯。
                    backend: "wasm",
                    wasmPaths: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/",
                    numThreads: 1,
                    simd: true
                }
            });
        })().catch(error => {
            enginePromise = null;
            throw error;
        });
    } else {
        // 模型可能已由相機／相簿按鈕在背景開始載入，仍需更新目前畫面的狀態。
        setStatus?.("OCR 模型正在背景下載與初始化，請稍候…");
    }
    return enginePromise;
}

async function preloadEngine(setStatus) {
    const engine = await getEngine(setStatus);
    setStatus?.("正在下載並初始化 OCR 模型…首次使用需連網");
    try {
        await engine.initialize();
    } catch (error) {
        // Worker 初始化失敗後 SDK 會關閉該 Worker，清除引擎以便下次重試。
        enginePromise = null;
        throw error;
    }
    setStatus?.("OCR 模型已準備完成");
}

async function recognizeNutritionLabel(image, setStatus) {
    const engine = await getEngine(setStatus);
    setStatus?.("辨識營養標示中…");
    try {
        const [result] = await engine.predict(image);
        return {
            items: result.items || [],
            lines: groupRows(result.items || []),
            metrics: result.metrics || {}
        };
    } catch (error) {
        enginePromise = null;
        throw error;
    }
}

window.resolvePaddleOCR({ recognize: recognizeNutritionLabel, preload: preloadEngine });
