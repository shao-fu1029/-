// 讓既有頁面程式等 PaddleOCR 模組準備好後再呼叫辨識。
window.paddleOCRReady = new Promise(function (resolve) {
    window.resolvePaddleOCR = resolve;
});

function waitForPaddleOCR(timeoutMs) {
    let timer;
    return Promise.race([
        window.paddleOCRReady,
        new Promise(function (_, reject) {
            timer = setTimeout(function () {
                reject(new Error("OCR 程式模組載入逾時，請重新整理頁面後再試。"));
            }, timeoutMs);
        })
    ]).finally(function () { clearTimeout(timer); });
}

    // ===== 合理性檢查門檻：只用來「提醒再確認」，不會擋下加入（組內可調整）=====
    const SANITY = {
        maxServings: 10,     // 一次吃超過 10 份（或超過整包份數的 2 倍）→ 提醒
        packMultiple: 2,     // 食用量超過整包的幾倍 → 提醒
        maxWeight: 1000      // 不知道整包重量時，一次超過 1000 g／mL → 提醒
    };

    // ===== 狀態 =====
    let records = loadJSON("mealRecords", []);   // 每筆：{id, date, meal, name, carbs, sugar, amountText, formula, checkedPhoto, input, awarded}
    let targets = loadJSON("mealTargets", {});   // 例如 { 午餐: 45 }
    let favorites = loadJSON("savedFoods", []);
    if (!Array.isArray(favorites)) favorites = [];
    let activeFavoriteId = null;
    let photoUsed = false;                        // 這次是否有上傳原圖
    let photoURL = null;
    let selectedPhotoFile = null;
    let editingId = null;                         // 正在編輯的紀錄 id（null = 新增模式）
        let ocrQueue = Promise.resolve();
    let ocrToken = 0;                             // 換照片時忽略舊照片的辨識結果
    let ocrEditRevision = 0;                      // 辨識期間手動修改過的欄位不得被覆蓋
    let lastFavoriteAmount = null;

    function $(id) { return document.getElementById(id); }
    function getRadio(name) { return document.querySelector('input[name="' + name + '"]:checked').value; }
    function setRadio(name, value) { document.querySelector('input[name="' + name + '"][value="' + value + '"]').checked = true; }
    function round1(x) { return Math.round(x * 10) / 10; }

    // 讀取數字欄位：空白 → null，非數字 → NaN
    function readNum(id) {
        const v = $(id).value.trim();
        if (v === "") return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : NaN;
    }

    // 依時間預設餐次
    function defaultMeal() {
        const h = new Date().getHours();
        if (h < 10) return "早餐";
        if (h < 14) return "午餐";
        if (h < 17) return "點心";
        return "晚餐";
    }

    function startNewFood() {
        if (editingId !== null) exitEdit();
        resetForm();
        $("formMsg").innerHTML = "";
        $("labelCard").scrollIntoView({ behavior: "smooth", block: "start" });
        $("photo").click();
    }

    // ===== 01 上傳照片 =====
    function clearPhoto() {
        ocrToken++;
        if (photoURL) URL.revokeObjectURL(photoURL);
        photoURL = null;
        selectedPhotoFile = null;
        $("photo").value = "";
        $("photoAlbum").value = "";
        $("photoBox").textContent = "尚未上傳照片";
        $("ocrBtn").disabled = true;
        $("ocrStatus").textContent = "第一次辨識需連網下載 PaddleOCR 模型，請稍候。";
        $("checkWrap").classList.add("hidden");
        $("checked").checked = false;
        photoUsed = false;
    }

    function selectPhoto(file) {
        if (!file) return;
        if (activeFavoriteId !== null && editingId === null) resetForm();
        ocrToken++;
        ocrEditRevision = 0;
        if (photoURL) URL.revokeObjectURL(photoURL);
        photoURL = URL.createObjectURL(file);
        selectedPhotoFile = file;
        $("photoBox").innerHTML = '<a href="' + photoURL + '" target="_blank" title="點擊開啟原圖"><img src="' + photoURL + '" alt="營養標示照片"></a>';
        ["servingSize", "servingsPerPack", "carbs", "sugar"].forEach(function (id) {
            $(id).value = "";
            $("f-" + id).classList.remove("flag-warn", "flag-ok");
            $("n-" + id).textContent = "";
        });
        activeFavoriteId = null;
        $("selectedFavorite").classList.add("hidden");
        photoUsed = true;
        $("ocrBtn").disabled = false;
        $("checkWrap").classList.remove("hidden");
        $("checked").checked = false;
        updatePackButtons();
        updateLive();
        queueOCR();
    }

    ["photo", "photoAlbum"].forEach(function (id) {
        // 使用者打開相機／相簿時就先載入模型，利用選照片的時間準備 OCR。
        $(id).addEventListener("click", function () {
            window.paddleOCRReady
                .then(function (paddle) { return paddle.preload(); })
                .catch(function () { /* 選好照片後會再試一次，並顯示錯誤訊息 */ });
        });
        $(id).addEventListener("change", function () { selectPhoto(this.files[0]); });
    });

    // ===== 02 自動擷取（PaddleOCR.js PP-OCRv5 mobile + 欄位解析）=====
    // OCR 前處理：轉正（依照片 EXIF 方向）→ 縮放到長邊 1000–2000 px → 灰階 → 對比拉伸
    // 手機原圖常達 4000 px，直接辨識很慢；縮放與灰階化可加快速度並減少彩色背景干擾
    async function prepareImage(file, setStatus) {
        let src;
        setStatus?.("正在讀取照片…");
        try {
            const bitmapPromise = createImageBitmap(file, { imageOrientation: "from-image" });
            let timer;
            try {
                src = await Promise.race([
                    bitmapPromise,
                    new Promise(function (_, reject) {
                        timer = setTimeout(function () { reject(new Error("照片解碼逾時")); }, 15000);
                    })
                ]);
            } catch (e) {
                // 解碼若逾時但稍後才完成，關閉遲到的 Bitmap 以免佔用記憶體。
                bitmapPromise.then(function (bitmap) { bitmap.close(); }).catch(function () {});
                throw e;
            } finally {
                clearTimeout(timer);
            }
        } catch (e) {
            const objectURL = URL.createObjectURL(file);
            try {
                src = await new Promise(function (resolve, reject) {
                    const img = new Image();
                    const timer = setTimeout(function () {
                        reject(new Error("照片讀取超過 15 秒，請改用相簿 JPG／PNG 或重新拍攝。"));
                    }, 15000);
                    img.onload = function () { clearTimeout(timer); resolve(img); };
                    img.onerror = function () { clearTimeout(timer); reject(new Error("瀏覽器無法讀取這張照片")); };
                    img.src = objectURL;
                });
            } finally {
                URL.revokeObjectURL(objectURL);
            }
        }
        const w0 = src.width, h0 = src.height;
        const longSide = Math.max(w0, h0);
        const scale = longSide > 2000 ? 2000 / longSide : longSide < 1000 ? 1000 / longSide : 1;
        const w = Math.round(w0 * scale), h = Math.round(h0 * scale);

        setStatus?.("照片已讀取，正在縮放影像…");
        await new Promise(function (resolve) { requestAnimationFrame(resolve); });
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(src, 0, 0, w, h);

        setStatus?.("影像已縮放，正在改善文字對比…");
        await new Promise(function (resolve) { requestAnimationFrame(resolve); });
        const img = ctx.getImageData(0, 0, w, h);
        const d = img.data;
        const hist = new Array(256).fill(0);
        for (let i = 0; i < d.length; i += 4) {
            const g = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
            d[i] = d[i + 1] = d[i + 2] = g;
            hist[g]++;
        }
        // 取第 2 與第 98 百分位當黑白點，把灰階拉滿 0–255（光線偏暗或反光的照片會比較清楚）
        const total = w * h;
        let acc = 0, lo = 0, hi = 255;
        for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.02) { lo = v; break; } }
        acc = 0;
        for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total * 0.02) { hi = v; break; } }
        if (hi - lo > 10) {
            for (let i = 0; i < d.length; i += 4) {
                const v = Math.max(0, Math.min(255, Math.round((d[i] - lo) * 255 / (hi - lo))));
                d[i] = d[i + 1] = d[i + 2] = v;
            }
        }
        ctx.putImageData(img, 0, 0);
        if (typeof src.close === "function") src.close();
        return canvas;
    }

    function queueOCR() {
        const file = selectedPhotoFile;
        const token = ++ocrToken;
        const editRevision = ocrEditRevision;
        const startedAt = performance.now();
        if (!file) return;
        const status = $("ocrStatus");
        let imageStatus = "正在準備照片…";
        let modelStatus = "正在準備 OCR 模型…";
        let imageReady = false;
        let modelReady = false;
        let slowProcessing = false;
        let processingFinished = false;
        function renderPreparationStatus() {
            if (token !== ocrToken || processingFinished) return;
            const messages = [];
            if (!imageReady) messages.push(imageStatus);
            if (!modelReady) messages.push(modelStatus);
            const current = messages.join("；") || "準備完成，開始辨識…";
            status.textContent = slowProcessing
                ? "處理已超過 30 秒（" + current + "），可能是照片解碼、模型載入或辨識推論較慢。可先手動填寫；若要重試，請重新整理頁面後再選照片。"
                : current;
        }
        const slowTimer = setTimeout(function () {
            if (token === ocrToken && $("ocrBtn").disabled) {
                slowProcessing = true;
                renderPreparationStatus();
            }
        }, 30000);
        $("ocrBtn").disabled = true;
        status.textContent = "準備自動擷取欄位…";
        ocrQueue = ocrQueue.catch(function () { /* 前一張照片失敗時仍可辨識新照片 */ }).then(async function () {
            if (token !== ocrToken) return;
            try {
                const results = await Promise.all([
                    prepareImage(file, function (message) {
                        imageStatus = message;
                        renderPreparationStatus();
                    }).then(function (canvas) {
                        imageReady = true;
                        renderPreparationStatus();
                        return canvas;
                    }),
                    waitForPaddleOCR(15000).then(async function (paddle) {
                        if (token !== ocrToken) return null;
                        modelStatus = "OCR 程式已載入，正在準備模型…";
                        renderPreparationStatus();
                        await paddle.preload(function (message) {
                            modelStatus = message;
                            renderPreparationStatus();
                        });
                        modelReady = true;
                        renderPreparationStatus();
                        return paddle;
                    })
                ]);
                const canvas = results[0];
                const paddle = results[1];
                if (token !== ocrToken) return;
                const result = await paddle.recognize(canvas, function (message) {
                    if (token === ocrToken) status.textContent = message;
                });
                if (token !== ocrToken) return;
                const lines = result.lines;
                if (ocrEditRevision !== editRevision) {
                    status.textContent = "辨識完成。你已手動修改欄位，系統保留你的內容；如需覆蓋，請點「重新辨識照片」。";
                    return;
                }
                fillFromOCR(parseLabel(lines));
                const elapsedSeconds = (performance.now() - startedAt) / 1000;
                const duration = elapsedSeconds <= 30
                    ? "已在 30 秒內完成（約 " + elapsedSeconds.toFixed(1) + " 秒）"
                    : "耗時約 " + elapsedSeconds.toFixed(1) + " 秒，超過 30 秒目標";
                status.textContent = "擷取完成，" + duration + "。請對照照片核對每一份量、包裝份數、總碳水與糖；黃色欄位要特別留意。";
            } catch (err) {
                if (token === ocrToken) status.textContent = "自動擷取失敗（" + err.message + "），可對照照片手動修正。";
            } finally {
                processingFinished = true;
                clearTimeout(slowTimer);
                if (token === ocrToken) $("ocrBtn").disabled = false;
            }
        });
    }
    $("ocrBtn").addEventListener("click", queueOCR);

    // 把擷取結果填入欄位並標示信心／交叉驗證結果
    function fillFromOCR(r) {
        if (r.basis) {
            setRadio("basis", r.basis);
            updateLabels();
        }
        setField("servingSize", r.servingSize);
        // 每 100 g/mL 基準時單位已固定，不用 OCR 的單位覆蓋
        if (r.servingSize && getRadio("basis") === "serving") $("servingUnit").value = r.servingSize.unit;
        setField("servingsPerPack", r.servingsPerPack);
        setField("carbs", r.carbs);
        setField("sugar", r.sugar);
        $("checked").checked = false;
        updatePackButtons();
        updateLabels();
        updateLive();
    }

    function setField(id, item) {
        const wrap = $("f-" + id);
        const note = $("n-" + id);
        function warn(text) { wrap.classList.add("flag-warn"); wrap.classList.remove("flag-ok"); note.className = "note warn"; note.textContent = text; }
        function ok(text) { wrap.classList.remove("flag-warn"); wrap.classList.add("flag-ok"); note.className = "note ok"; note.textContent = text; }

        if (!item) { $(id).value = ""; warn("未擷取到，請對照原圖手動輸入"); return; }
        $(id).value = item.value;
        const conf = Math.round(item.conf);
        const unit100 = getRadio("basis") === "serving" && $("servingUnit").value === "mL" ? "每 100 毫升" : "每 100 公克";

        if (item.check === "match") {
            ok("✓ 與「" + unit100 + "」欄交叉驗證一致（OCR 信心 " + conf + "%），仍請對照原圖");
        } else if (item.check === "swapped") {
            warn("兩欄順序看起來相反，已依「" + unit100 + "」欄換算改用 " + item.value + "，請對照原圖確認");
        } else if (item.check === "mismatch") {
            warn("「每份」" + item.all[0] + " 與「" + unit100 + "」" + item.all[1] + " 換算對不起來，可能讀錯，請對照原圖");
        } else if (conf < LOW_CONF) {
            warn("信心 " + conf + "%（偏低），請對照原圖核對");
        } else {
            ok("已擷取（信心 " + conf + "%），仍請對照原圖確認");
        }
    }

    // 手動修改欄位後，取消 OCR 標示
    ["servingSize", "servingsPerPack", "carbs", "sugar"].forEach(function (id) {
        $(id).addEventListener("input", function () {
            $("f-" + id).classList.remove("flag-warn", "flag-ok");
            $("n-" + id).textContent = "";
            if (id === "servingsPerPack") updatePackButtons();
        });
    });

    // ===== 依標示基準／輸入方式更新欄位文字 =====
    function basisUnit() {
        const basis = getRadio("basis");
        if (basis === "100g") return "g";
        if (basis === "100ml") return "mL";
        return $("servingUnit").value;
    }

    function updateLabels() {
        const basis = getRadio("basis");
        const mode = getRadio("mode");
        const base = basis === "serving" ? "每份" : basis === "100g" ? "每 100 公克" : "每 100 毫升";

        // 每 100 g/mL 時，每一份量的單位跟著基準
        if (basis !== "serving") {
            $("servingUnit").value = basisUnit();
            $("servingUnit").disabled = true;
        } else {
            $("servingUnit").disabled = false;
        }

        $("carbsLabel").textContent = base + "總碳水化合物（公克）";
        $("sugarLabel").textContent = base + "糖（公克，選填）";

        if (mode === "servings") {
            $("amountLabel").textContent = "實際吃了幾份";
            $("amount").placeholder = "例如 1";
        } else {
            const u = basisUnit() === "mL" ? "毫升 (mL)" : "公克 (g)";
            $("amountLabel").textContent = "實際食用量（" + u + "）";
            $("amount").placeholder = "例如 25";
        }

        // 提示什麼時候需要「每一份量」
        $("servingSizeHint").textContent = needServingSize() ? "目前的輸入方式需要此欄位" : "選填（換算份數與重量、檢查數值合理性時會用到）";
    }

    function needServingSize() {
        const basis = getRadio("basis");
        const mode = getRadio("mode");
        return (basis === "serving" && mode === "weight") || (basis !== "serving" && mode === "servings");
    }

    // 吃半包／整包快速鍵（需要「本包裝含幾份」）
    function updatePackButtons() {
        const n = readNum("servingsPerPack");
        $("packButtons").classList.toggle("hidden", !(n > 0));
    }
    function setPack(fraction) {
        const n = readNum("servingsPerPack");
        setRadio("mode", "servings");
        updateLabels();
        $("amount").value = round1(n * fraction);
        updateLive();
    }

    // ===== 常用食品：核對一次，之後只需選擇本次食用量 =====
    function renderFavorites() {
        const query = $("favoriteSearch").value.trim().toLocaleLowerCase();
        const list = $("favoritesList");
        list.replaceChildren();
        $("favoriteCount").textContent = "已存 " + favorites.length + " 項";
        const items = favorites.filter(function (f) {
            return f && typeof f.name === "string" && f.name.toLocaleLowerCase().includes(query);
        }).sort(function (a, b) { return (b.lastUsed || 0) - (a.lastUsed || 0); });
        if (!items.length) {
            const empty = document.createElement("p");
            empty.className = "empty";
            empty.textContent = favorites.length ? "找不到符合的食品。" : "還沒有常用食品。拍照核對並加入本餐後，會自動出現在這裡。";
            list.appendChild(empty);
            return;
        }
        items.forEach(function (f) {
            const card = document.createElement("div");
            card.className = "favorite-item";
            const name = document.createElement("strong");
            name.textContent = f.name;
            const detail = document.createElement("span");
            detail.className = "meta";
            detail.textContent = (f.basis === "100g" ? "每 100 公克" : f.basis === "100ml" ? "每 100 毫升" : "每份") +
                "總碳水 " + f.carbs + " g" + (f.servingsPerPack ? " · 一包 " + f.servingsPerPack + " 份" : "");
            const use = document.createElement("button");
            use.type = "button";
            use.textContent = "選用";
            use.setAttribute("aria-label", "選用常用食品 " + f.name);
            use.onclick = function () { loadFavorite(f.id); };
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "link";
            remove.textContent = "移除";
            remove.setAttribute("aria-label", "移除常用食品 " + f.name);
            remove.onclick = function () { removeFavorite(f.id); };
            const actions = document.createElement("div");
            actions.className = "favorite-actions";
            actions.append(use, remove);
            card.append(name, detail, actions);
            list.appendChild(card);
        });
    }

    function loadFavorite(id) {
        const f = favorites.find(function (item) { return item.id === id; });
        if (!f) return;
        if (editingId !== null) exitEdit();
        resetForm();
        activeFavoriteId = id;
        $("foodName").value = f.name;
        setRadio("basis", f.basis || "serving");
        setRadio("mode", f.lastMode || "servings");
        $("servingUnit").value = f.servingUnit || "g";
        ["servingSize", "servingsPerPack", "carbs", "sugar"].forEach(function (field) {
            $(field).value = f[field] === null || f[field] === undefined ? "" : f[field];
        });
        lastFavoriteAmount = f.lastAmount > 0 ? f.lastAmount : null;
        $("lastAmountButton").classList.toggle("hidden", lastFavoriteAmount === null);
        if (lastFavoriteAmount !== null) $("lastAmountButton").textContent = "和上次一樣：" + lastFavoriteAmount + (f.lastMode === "weight" ? " " + (f.basis === "100ml" || f.servingUnit === "mL" ? "mL" : "g") : " 份");
        $("selectedFavorite").textContent = "已帶入「" + f.name + "」的標示數值。請輸入本次吃了多少；若跟上次相同，可點快速帶入。";
        $("selectedFavorite").classList.remove("hidden");
        $("formMsg").innerHTML = "";
        updateLabels();
        updatePackButtons();
        updateLive();
        $("amountCard").scrollIntoView({ behavior: "smooth", block: "start" });
    }

    function removeFavorite(id) {
        const f = favorites.find(function (item) { return item.id === id; });
        if (!f || !confirm("從常用食品移除「" + f.name + "」？已加入的飲食紀錄會保留。")) return;
        favorites = favorites.filter(function (item) { return item.id !== id; });
        saveJSON("savedFoods", favorites);
        if (activeFavoriteId === id) {
            activeFavoriteId = null;
            $("selectedFavorite").classList.add("hidden");
        }
        renderFavorites();
    }

    function saveFavorite(input) {
        const existing = favorites.find(function (f) { return f.id === activeFavoriteId; }) ||
            favorites.find(function (f) {
                return f.name === input.name && f.basis === input.basis &&
                    f.servingSize === input.servingSize && f.servingUnit === input.servingUnit &&
                    f.carbs === input.carbs && f.sugar === input.sugar;
            });
        const item = existing || { id: String(Date.now()) + "-" + Math.random().toString(36).slice(2, 8) };
        Object.assign(item, {
            name: input.name, basis: input.basis, servingSize: input.servingSize,
            servingUnit: input.servingUnit, servingsPerPack: input.servingsPerPack,
            carbs: input.carbs, sugar: input.sugar,
            lastAmount: input.amount, lastMode: input.mode, lastUsed: Date.now()
        });
        if (!existing) favorites.push(item);
        saveJSON("savedFoods", favorites);
        renderFavorites();
        return item.id;
    }

    // ===== 計算 + 檢查 =====
    // 回傳 { missing: 未填欄位, errors: 不可能／不合法的數值（擋下）, warnings: 偏離常理需再確認（不擋）, ...計算結果 }
    // forAdd = true 時才檢查「已對照原圖」（即時計算不需要）
    function calculate(forAdd) {
        const missing = [], errors = [], warnings = [];
        const name = $("foodName").value.trim();
        const basis = getRadio("basis");
        const mode = getRadio("mode");
        const unit = basisUnit();
        const servingSize = readNum("servingSize");
        const servingsPerPack = readNum("servingsPerPack");
        const carbs = readNum("carbs");
        const sugar = readNum("sugar");
        const amount = readNum("amount");
        const base = basis === "serving" ? "每份" : basis === "100g" ? "每 100 g" : "每 100 mL";

        // ---- 必填與格式 ----
        if (carbs === null) missing.push(base + "總碳水化合物");
        else if (isNaN(carbs) || carbs < 0) errors.push("總碳水化合物需為 0 以上的數字。");
        if (sugar !== null && (isNaN(sugar) || sugar < 0)) errors.push("糖需為 0 以上的數字，或留白。");
        if (amount === null) missing.push("實際食用量");
        else if (isNaN(amount) || amount <= 0) errors.push("實際食用量需大於 0。");
        if (servingSize !== null && !(servingSize > 0)) errors.push("每一份量需大於 0，或留白。");
        else if (servingSize === null && needServingSize()) missing.push("每一份量（目前的輸入方式需要）");
        if (servingsPerPack !== null && !(servingsPerPack > 0)) errors.push("本包裝份數需大於 0，或留白。");

        const carbsOK = carbs !== null && carbs >= 0;
        const ssOK = servingSize > 0;

        // ---- 不可能的數值（擋下）----
        if (carbsOK && sugar !== null && sugar > carbs) {
            errors.push("糖包含在總碳水內，糖不應大於總碳水，請對照原圖核對。");
        }
        if (carbsOK && basis === "serving" && ssOK && unit === "g" && carbs > servingSize) {
            errors.push("每份總碳水（" + carbs + " g）大於每一份量（" + servingSize + " g）——食物裡的碳水不可能比食物本身還重。" +
                "常見原因是讀到了「每 100 公克」那一欄，請對照原圖。");
        }
        if (carbsOK && basis === "100g" && carbs > 100) {
            errors.push("每 100 公克的總碳水不可能超過 100 公克，請對照原圖核對。");
        }

        // ---- 偏離常理（提醒再確認，不擋）----
        if (carbsOK && basis === "serving" && ssOK && unit === "mL" && carbs > servingSize) {
            warnings.push("每份總碳水（" + carbs + " g）比每一份量（" + servingSize + " mL）還多，只有糖漿、蜂蜜這類濃稠液體才可能，請確認沒有讀到「每 100 毫升」欄。");
        }
        if (carbsOK && basis === "100ml" && carbs > 100) {
            warnings.push("每 100 毫升總碳水超過 100 公克，只有糖漿、蜂蜜這類濃稠液體才可能，請再確認。");
        }
        const amountOK = amount !== null && amount > 0;
        const sppOK = servingsPerPack > 0;
        if (amountOK && mode === "servings") {
            const limit = Math.max(SANITY.maxServings, sppOK ? servingsPerPack * SANITY.packMultiple : 0);
            if (amount > limit) warnings.push("食用量 " + amount + " 份偏多" + (sppOK ? "（整包只有 " + servingsPerPack + " 份）" : "") + "，請確認不是把重量填成份數。");
        }
        if (amountOK && mode === "weight") {
            const packWeight = sppOK && ssOK && $("servingUnit").value === unit ? servingsPerPack * servingSize : null;
            if (packWeight && amount > packWeight * SANITY.packMultiple) {
                warnings.push("食用量 " + amount + " " + unit + " 超過整包（約 " + round1(packWeight) + " " + unit + "）的 " + SANITY.packMultiple + " 倍，請再確認。");
            } else if (!packWeight && amount > SANITY.maxWeight) {
                warnings.push("食用量 " + amount + " " + unit + " 偏多，請再確認單位。");
            }
        }

        if (forAdd && photoUsed && !$("checked").checked) errors.push("請先對照照片核對數值，並勾選「我已對照照片」。");

        if (missing.length > 0 || errors.length > 0) return { missing: missing, errors: errors, warnings: warnings };

        // ---- 換算 ----
        let factor, amountExpr, amountText;
        if (basis === "serving") {
            if (mode === "servings") {
                factor = amount;
                amountExpr = amount + " 份";
                amountText = amount + " 份" + (ssOK ? "（約 " + round1(amount * servingSize) + " " + unit + "）" : "");
            } else {
                factor = amount / servingSize;
                amountExpr = "（" + amount + " " + unit + " ÷ 每份 " + servingSize + " " + unit + "）";
                amountText = amount + " " + unit + "（約 " + round1(factor) + " 份）";
            }
        } else {
            if (mode === "weight") {
                factor = amount / 100;
                amountExpr = "（" + amount + " " + unit + " ÷ 100）";
                amountText = amount + " " + unit;
            } else {
                factor = amount * servingSize / 100;
                amountExpr = "（" + amount + " 份 × " + servingSize + " " + unit + " ÷ 100）";
                amountText = amount + " 份（約 " + round1(amount * servingSize) + " " + unit + "）";
            }
        }

        const total = round1(carbs * factor);
        const sugarTotal = sugar === null ? null : round1(sugar * factor);

        return {
            missing: [], errors: [], warnings: warnings,
            name: name,
            carbs: total,
            sugar: sugarTotal,
            amountText: amountText,
            formula: base + "總碳水 " + carbs + " g × " + amountExpr + " = " + total + " g",
            // 原始輸入：之後「編輯」時用來還原表單
            input: {
                name: name, basis: basis, mode: mode,
                servingSize: servingSize, servingUnit: $("servingUnit").value, servingsPerPack: servingsPerPack,
                carbs: carbs, sugar: sugar, amount: amount
            }
        };
    }

    function resultHTML(c) {
        return "本次攝取（" + escapeHTML(c.amountText) + "）：總碳水 <b>" + c.carbs + " g</b>" +
            (c.sugar !== null ? "　｜　糖 " + c.sugar + " g（已含在總碳水內）" : "") +
            '<div class="formula">計算式：' + escapeHTML(c.formula) + "</div>";
    }

    function listHTML(items) { return items.map(escapeHTML).join("<br>"); }

    // 即時計算：任何欄位變動就更新結果區
    function updateLive() {
        const c = calculate(false);
        const box = $("result");
        if (c.errors.length > 0) {
            box.innerHTML = '<div class="msg error">' + listHTML(c.errors) + "</div>";
        } else if (c.missing.length > 0) {
            box.innerHTML = '<span class="meta">尚未完成，請填寫：' + escapeHTML(c.missing.join("、")) + "</span>";
        } else {
            box.innerHTML = resultHTML(c) +
                (c.warnings.length > 0 ? '<div class="msg warn">⚠️ ' + listHTML(c.warnings) + "</div>" : "");
        }
    }

    // ===== 04 加入本餐／儲存修改 =====
    function addRecord(confirmed) {
        const c = calculate(true);
        if (c.missing.length > 0 || c.errors.length > 0) {
            const parts = [];
            if (c.missing.length > 0) parts.push("請填寫：" + c.missing.join("、"));
            $("formMsg").innerHTML = '<div class="msg error">' + listHTML(parts.concat(c.errors)) + "</div>";
            return;
        }
        // 有「偏離常理」的提醒時，要使用者再按一次確認
        if (c.warnings.length > 0 && !confirmed) {
            $("formMsg").innerHTML = '<div class="msg warn">⚠️ ' + listHTML(c.warnings) +
                '<br><button type="button" onclick="addRecord(true)">數值無誤，仍要' + (editingId ? "儲存" : "加入") + "</button></div>";
            return;
        }

        if (!c.name) {
            c.name = "未命名食品 · " + new Date().toLocaleString("zh-TW", {
                month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
            });
            c.input.name = c.name;
        }

        const checkedPhoto = photoUsed && $("checked").checked;

        if (editingId !== null) {
            const r = records.find(function (x) { return x.id === editingId; });
            if (r) {
                r.name = c.name;
                r.carbs = c.carbs;
                r.sugar = c.sugar;
                r.amountText = c.amountText;
                r.formula = c.formula;
                r.input = c.input;
                r.checkedPhoto = checkedPhoto || r.checkedPhoto;
                r.edited = nowText();
                saveJSON("mealRecords", records);
                if ($("saveFood").checked) {
                    try {
                        r.favoriteId = saveFavorite(c.input);
                        saveJSON("mealRecords", records);
                    } catch (err) { /* 紀錄已儲存；常用食品儲存失敗不影響紀錄 */ }
                }
            }
            $("formMsg").innerHTML = '<div class="msg info">已更新「' + escapeHTML(c.name) + "」：" + c.carbs + " g（修改不會重複給點）</div>";
            exitEdit();
            resetForm();
            render();
            return;
        }

        const award = awardForRecord(checkedPhoto);
        const record = {
            id: Date.now(),
            date: getToday(),
            meal: $("meal").value,
            name: c.name,
            carbs: c.carbs,
            sugar: c.sugar,
            amountText: c.amountText,
            formula: c.formula,
            checkedPhoto: checkedPhoto,
            input: c.input,
            awarded: award.awarded
        };
        records.push(record);
        saveJSON("mealRecords", records);

        let favoriteMessage = "";
        if ($("saveFood").checked) {
            try {
                record.favoriteId = saveFavorite(c.input);
                saveJSON("mealRecords", records);
                favoriteMessage = "<br>已存入常用食品，下次可直接選用。";
            } catch (err) {
                favoriteMessage = "<br>常用食品未能儲存，請檢查瀏覽器空間。";
            }
        }

        $("formMsg").innerHTML =
            '<div class="msg points">已加入「' + escapeHTML($("meal").value) + "」：" + escapeHTML(c.name) + " " + c.carbs + " g<br>" + listHTML(award.msgs) + favoriteMessage + "</div>";

        resetForm();
        render();
    }

    // 加入後清空，準備輸入下一項食品
    function resetForm() {
        ["foodName", "servingSize", "servingsPerPack", "carbs", "sugar", "amount"].forEach(function (id) {
            $(id).value = "";
        });
        ["servingSize", "servingsPerPack", "carbs", "sugar"].forEach(function (id) {
            $("f-" + id).classList.remove("flag-warn", "flag-ok");
            $("n-" + id).textContent = "";
        });
        clearPhoto();
        activeFavoriteId = null;
        $("selectedFavorite").classList.add("hidden");
        $("saveFood").checked = true;
        lastFavoriteAmount = null;
        $("lastAmountButton").classList.add("hidden");
        updatePackButtons();
        updateLabels();
        $("result").textContent = "尚未計算";
    }

    // ===== 編輯紀錄：把原始輸入載回表單 =====
    function startEdit(id) {
        const r = records.find(function (x) { return x.id === id; });
        if (!r || !r.input) return;
        const i = r.input;
        resetForm();
        editingId = id;
        activeFavoriteId = r.favoriteId || null;
        $("foodName").value = i.name;
        setRadio("basis", i.basis);
        setRadio("mode", i.mode);
        $("servingUnit").value = i.servingUnit || "g";
        $("servingSize").value = i.servingSize === null ? "" : i.servingSize;
        $("servingsPerPack").value = i.servingsPerPack === null ? "" : i.servingsPerPack;
        $("carbs").value = i.carbs;
        $("sugar").value = i.sugar === null ? "" : i.sugar;
        $("amount").value = i.amount;
        updateLabels();
        updatePackButtons();
        updateLive();
        $("addBtn").textContent = "儲存修改";
        $("cancelEditBtn").classList.remove("hidden");
        $("formMsg").innerHTML = '<div class="msg info">正在編輯「' + escapeHTML(r.name) + "」。修改後按「儲存修改」。</div>";
        render();
        $("labelCard").scrollIntoView({ behavior: "smooth" });
    }

    function exitEdit() {
        editingId = null;
        $("addBtn").textContent = "加入本餐";
        $("cancelEditBtn").classList.add("hidden");
    }

    function cancelEdit() {
        exitEdit();
        resetForm();
        $("formMsg").innerHTML = "";
        render();
    }

    function deleteRecord(id) {
        const r = records.find(function (x) { return x.id === id; });
        if (!r) return;
        if (!confirm("確定刪除「" + r.name + "」？" + (r.awarded && (r.awarded.record || r.awarded.photo) ? "\n當初這筆紀錄獲得的點數會扣回。" : ""))) return;
        if (editingId === id) cancelEdit();
        const res = deleteMealRecord(id);
        records = loadJSON("mealRecords", []);
        $("formMsg").innerHTML = '<div class="msg info">已刪除「' + escapeHTML(r.name) + "」" + (res && res.deducted ? "，扣回 " + res.deducted + " 點" : "") + "</div>";
        render();
    }

    // ===== 餐次目標（使用者自行輸入）=====
    function saveTarget() {
        const t = readNum("target");
        if (t === null || isNaN(t) || t <= 0) {
            $("goalMsg").innerHTML = '<div class="msg error">請輸入大於 0 的目標，或按「清除目標」。</div>';
            return;
        }
        targets[$("meal").value] = t;
        saveJSON("mealTargets", targets);
        const bonus = awardForGoal();
        $("goalMsg").innerHTML = '<div class="msg ' + (bonus ? "points" : "info") + '">已儲存「' + $("meal").value + "」目標 " + t + " g" + (bonus ? "<br>" + bonus : "") + "</div>";
        render();
    }

    function clearTarget() {
        delete targets[$("meal").value];
        saveJSON("mealTargets", targets);
        $("goalMsg").innerHTML = "";
        render();
    }

    function renderDailyDashboard() {
        const todayRecords = records.filter(function (r) { return r.date === getToday(); });
        const streak = getStreak();
        const step = streak % RULES.STREAK.days;
        const remaining = RULES.STREAK.days - step;
        const sum = todayRecords.reduce(function (total, r) { return total + (Number(r.carbs) || 0); }, 0);
        $("dailyCount").textContent = todayRecords.length + " 筆";
        $("dailyStreak").textContent = streak + " 天";
        $("dailyCarbs").textContent = round1(sum) + " g";
        const loggedToday = loadJSON("streak", {}).lastDate === getToday();
        $("dailyNext").textContent = (loggedToday && streak > 0 && step === 0 ? "已獲得本階段獎勵！" : "") +
            "再連續記錄 " + remaining + " 天可獲得 " + RULES.STREAK.points + " 點" + (loggedToday ? "（從明天起算）" : "（包含今天）");
        $("streakBar").style.width = (step / RULES.STREAK.days * 100) + "%";
        $("streakProgress").setAttribute("aria-valuenow", String(step));
        $("dailyMeals").innerHTML = MEALS.map(function (meal) {
            const group = todayRecords.filter(function (r) { return r.meal === meal; });
            const total = round1(group.reduce(function (v, r) { return v + (Number(r.carbs) || 0); }, 0));
            return '<div class="daily-meal"><b>' + escapeHTML(meal) + '</b><span>' + (group.length ? group.length + ' 筆 · ' + total + ' g' : '尚未記錄') + '</span></div>';
        }).join("");
    }

    // ===== 畫面更新 =====
    function render() {
        renderDailyDashboard();
        const meal = $("meal").value;
        const today = getToday();
        const list = records.filter(function (r) { return r.date === today && r.meal === meal; });
        const total = round1(list.reduce(function (s, r) { return s + r.carbs; }, 0));
        const target = targets[meal];

        $("todayText").textContent = "（" + today + "）";
        $("currentMealName").textContent = meal;
        $("heroStatus").textContent = "今天「" + meal + "」已記錄總碳水 " + total + " g" + (target > 0 ? "／個人目標 " + target + " g" : "");
        $("target").value = target || "";

        // 本餐摘要
        if (target > 0) {
            const pct = Math.round(total / target * 100);
            let extra = "";
            if (total > target) extra = "<br>已記錄的總碳水超過你輸入的目標 " + round1(total - target) + " g。";
            $("summary").innerHTML =
                "本餐已記錄 <b>" + total + " / " + target + " g</b>（約 " + pct + "%）" +
                '<div class="progress"><div style="width:' + Math.min(pct, 100) + '%"></div></div>' +
                '<span class="meta">目標由使用者依個人計畫輸入；未記錄的食品不會計入。</span>' + extra;
        } else {
            $("summary").innerHTML =
                "本餐已記錄總碳水 <b>" + total + " g</b><br>" +
                '<span class="meta">未設定本餐目標：只顯示已記錄數值，不做目標對照。</span>';
        }

        // 紀錄清單
        const ul = $("recordList");
        ul.innerHTML = "";
        if (list.length === 0) {
            ul.innerHTML = '<li class="empty">本餐尚未加入食品</li>';
        }
        list.forEach(function (r) {
            const li = document.createElement("li");
            if (r.id === editingId) li.className = "editing";
            const info = document.createElement("div");
            info.innerHTML =
                "<b></b>：總碳水 " + r.carbs + " g" + (r.sugar !== null ? "（糖 " + r.sugar + " g）" : "") +
                '<div class="meta"></div>';
            info.querySelector("b").textContent = r.name;   // 用 textContent 避免輸入的名稱被當成 HTML
            info.querySelector(".meta").textContent = "食用量：" + r.amountText + "｜" + r.formula +
                (r.checkedPhoto ? "｜已對照原圖" : "") + (r.edited ? "｜已修改" : "");

            const actions = document.createElement("div");
            actions.className = "actions";
            if (r.input) {
                const edit = document.createElement("button");
                edit.className = "link edit";
                edit.textContent = r.id === editingId ? "編輯中" : "編輯";
                edit.disabled = r.id === editingId;
                edit.onclick = function () { startEdit(r.id); };
                actions.appendChild(edit);
            }
            const del = document.createElement("button");
            del.className = "link";
            del.textContent = "刪除";
            del.onclick = function () { deleteRecord(r.id); };
            actions.appendChild(del);

            li.appendChild(info);
            li.appendChild(actions);
            ul.appendChild(li);
        });

        // 點數區
        $("points").textContent = getPoints();
        refreshNavPoints();
        $("todayPoints").textContent =
            "今日集點：加入紀錄 " + getDailyCount("reward") + "／" + RULES.RECORD.dailyLimit +
            " 次、附原圖核對 " + getDailyCount("photo") + "／" + RULES.PHOTO_CHECK.dailyLimit +
            " 次｜連續記錄 " + getStreak() + " 天";
    }

    // ===== 事件 =====
    document.querySelectorAll('input[name="basis"], input[name="mode"]').forEach(function (el) {
        el.addEventListener("change", function () { updateLabels(); updateLive(); });
    });
    $("servingUnit").addEventListener("change", function () { updateLabels(); updateLive(); });
    document.querySelectorAll('input[name="basis"]').forEach(function (el) {
        el.addEventListener("change", function () { if (selectedPhotoFile) ocrEditRevision++; });
    });
    $("servingUnit").addEventListener("change", function () { if (selectedPhotoFile) ocrEditRevision++; });
    ["foodName", "servingSize", "servingsPerPack", "carbs", "sugar", "amount", "checked"].forEach(function (id) {
        $(id).addEventListener("input", function () {
            if (selectedPhotoFile && ["servingSize", "servingsPerPack", "carbs", "sugar"].includes(id)) ocrEditRevision++;
            updateLive();
            // 數值改了，之前「仍要加入」的確認就不算數
            if ($("formMsg").querySelector(".warn")) $("formMsg").innerHTML = "";
        });
    });
    $("meal").addEventListener("change", function () { $("goalMsg").innerHTML = ""; render(); });
    $("favoriteSearch").addEventListener("input", renderFavorites);
    $("lastAmountButton").addEventListener("click", function () {
        if (lastFavoriteAmount === null) return;
        $("amount").value = lastFavoriteAmount;
        updateLive();
    });

    // 從其他頁（歷史紀錄、兌換）返回時，重新讀取資料
    window.addEventListener("pageshow", function (e) {
        if (e.persisted) {
            records = loadJSON("mealRecords", []);
            targets = loadJSON("mealTargets", {});
            favorites = loadJSON("savedFoods", []);
            if (!Array.isArray(favorites)) favorites = [];
            render();
            renderFavorites();
        }
    });

    // ===== 開啟網頁時 =====
    $("meal").value = defaultMeal();
    updateLabels();
    render();
    renderFavorites();
