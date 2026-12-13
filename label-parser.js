// ===== 營養標示欄位擷取（關鍵詞／版面規則版）=====
// 輸入：OCR 回傳的文字行 [{ text, conf }]，conf 為 0–100 的信心值
// 輸出：每一份量、本包裝份數、總碳水、糖、標示基準，以及各欄位的信心值與「雙欄交叉驗證」結果

const LOW_CONF = 75;   // 信心低於這個值 → 標示「請核對」

// 文字前處理：全形數字轉半形、拿掉中文字之間的空白、修正「20 . 5」這類斷開的小數點
function normalizeLine(s) {
    s = s.replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
    s = s.replace(/[．]/g, ".").replace(/[％]/g, "%");
    s = s.replace(/包装/g, "包裝"); // PaddleOCR 偶爾會以簡體辨識包裝欄位
    s = s.replace(/([一-鿿])\s+(?=[一-鿿])/g, "$1");
    s = s.replace(/(\d)\s*\.\s*(\d)/g, "$1.$2");
    return s.trim();
}

// 取出一行裡「不是百分比」的數字（跳過每日參考值百分比欄）
function numbersIn(s) {
    const out = [];
    const re = /(\d+(?:\.\d+)?)\s*(%)?/g;
    let m;
    while ((m = re.exec(s)) !== null) {
        if (!m[2]) out.push(Number(m[1]));
    }
    return out;
}

// ===== 雙欄交叉驗證 =====
// 台灣營養標示常同時列「每份」與「每 100 公克（毫升）」兩欄，兩欄必須滿足：
//     每 100 欄 ≈ 每份欄 × 100 ÷ 每一份量
// 標示數值本身有四捨五入（最多差 0.5），換算後誤差會被放大 100 ÷ 每一份量 倍，
// 所以容許誤差 = 0.5 × 100 ÷ 份量（每份欄的進位誤差）＋ 0.5（每 100 欄自己的進位誤差）
function columnsAgree(perServing, per100, servingSize) {
    const expected = perServing * 100 / servingSize;
    const tol = 0.5 * 100 / servingSize + 0.5;
    return Math.abs(expected - per100) <= tol;
}

// 回傳 "match"（一致）｜"swapped"（兩欄順序相反，已自動改用正確那欄）｜"mismatch"（對不起來）｜null（無法驗證）
function crossCheck(item, servingSize) {
    if (!item || !item.all || item.all.length < 2 || !(servingSize > 0)) return null;
    const a = item.all[0], b = item.all[1];
    if (columnsAgree(a, b, servingSize)) return "match";
    if (columnsAgree(b, a, servingSize)) {
        item.value = b;               // 第 2 個數字才是「每份」
        item.all = [b, a].concat(item.all.slice(2));
        return "swapped";
    }
    return "mismatch";
}

function parseLabel(rawLines) {
    const lines = rawLines
        .map(function (l) { return { text: normalizeLine(l.text || ""), conf: Number(l.conf) || 0 }; })
        .filter(function (l) { return l.text !== ""; });

    const all = lines.map(function (l) { return l.text; }).join("\n");

    // ---- 判斷標示有哪些欄：每份／每 100 公克（毫升）----
    const m100 = all.match(/每\s*100\s*(公克|克|g|毫升|ml)/i);
    const has100 = !!m100;
    const unit100 = m100 && /毫升|ml/i.test(m100[1]) ? "mL" : "g";
    // 「每份」欄標題（排除「每份量」「每一份量」那一行）
    const hasServingCol = lines.some(function (l) {
        return /每份/.test(l.text) && !/份量/.test(l.text);
    });

    const result = {
        basis: null,            // "serving" | "100g" | "100ml"
        servingSize: null,      // { value, unit, conf }
        servingsPerPack: null,  // { value, conf }
        carbs: null,            // { value, conf, all, check }
        sugar: null             // { value, conf, all, check }
    };

    lines.forEach(function (l) {
        const t = l.text;

        // 每一份量 30 公克
        if (!result.servingSize && /每一?份量/.test(t)) {
            const m = t.match(/(\d+(?:\.\d+)?)\s*(公克|克|g|毫升|ml)/i);
            if (m) {
                result.servingSize = {
                    value: Number(m[1]),
                    unit: /毫升|ml/i.test(m[2]) ? "mL" : "g",
                    conf: l.conf
                };
            }
        }

        // 本包裝含 2 份
        if (!result.servingsPerPack && /包裝含/.test(t)) {
            const after = t.split(/包裝含/)[1] || "";
            const nums = numbersIn(after);
            if (nums.length > 0) result.servingsPerPack = { value: nums[0], conf: l.conf };
        }

        // 碳水化合物 20.0 公克 66.7 公克
        if (!result.carbs && /碳水|化合物/.test(t)) {
            const after = t.replace(/^.*?(碳水化合物|化合物|碳水)/, "");
            const nums = numbersIn(after);
            if (nums.length > 0) result.carbs = { value: nums[0], conf: l.conf, all: nums, check: null };
        }

        // OCR 有時將碳水與下一列的糖合併在同一行；僅接受糖字緊接數值的情況，避免把說明文字誤當欄位。
        if (!result.sugar) {
            const sugarMatch = t.match(/(?:^|[^代糖醣])[糖醣](?!醇)\s*[:：]?\s*(?=\d)/);
            if (sugarMatch) {
                const after = t.slice(sugarMatch.index + sugarMatch[0].length);
                const nums = numbersIn(after);
                if (nums.length > 0) result.sugar = { value: nums[0], conf: l.conf, all: nums, check: null };
            }
        }
    });

    // ---- 決定標示基準 ----
    // 有「每份」欄 → 以每份計算（第 1 個數字）；只有「每 100」欄 → 以每 100 g/mL 計算
    if (hasServingCol || (!has100 && result.servingSize)) {
        result.basis = "serving";
    } else if (has100) {
        result.basis = unit100 === "mL" ? "100ml" : "100g";
    }

    // ---- 雙欄交叉驗證：同時有「每份」「每 100」兩欄，且份量單位與每 100 欄單位相同時才做 ----
    if (result.basis === "serving" && has100 && result.servingSize && result.servingSize.unit === unit100) {
        const ss = result.servingSize.value;
        if (result.carbs) result.carbs.check = crossCheck(result.carbs, ss);
        if (result.sugar) result.sugar.check = crossCheck(result.sugar, ss);
    }

    return result;
}

// 讓 Node.js 也能載入做測試（瀏覽器中忽略）
if (typeof module !== "undefined") {
    module.exports = { parseLabel: parseLabel, normalizeLine: normalizeLine, columnsAgree: columnsAgree, LOW_CONF: LOW_CONF };
}
