// ===== 共用：點數系統與資料存取（index / history / rewards 三頁共用）=====
// 所有資料存在瀏覽器 localStorage；key 沿用舊版 points / rewardDate / rewardCount，舊點數不會遺失
// 注意：這是課程原型，點數只存在使用者自己的瀏覽器，技術上可被竄改；正式版需要後端帳號與伺服器端驗證

// ---- 集點規則（要改點數只改這裡）----
const RULES = {
    RECORD: { points: 10, dailyLimit: 3 },        // 加入本餐紀錄
    PHOTO_CHECK: { points: 5, dailyLimit: 3 },   // 附標示原圖，且勾選「已對照原圖核對」
    GOAL: { points: 10 },                        // 第一次設定餐次目標（一次性）
    STREAK: { days: 7, points: 30 }              // 每連續記錄滿 7 天
};

// ---- 兌換商品（示意，組內可自行調整）----
const REWARDS = [
    { id: "demo_coupon_30", icon: "🎟️", name: "體驗優惠券（模擬）", cost: 30 },
    { id: "demo_coupon_60", icon: "🎫", name: "飲品優惠券（模擬）", cost: 60 },
    { id: "egg", icon: "🥚", name: "茶葉蛋", cost: 500 },
    { id: "tea", icon: "🍵", name: "無糖茶飲兌換券", cost: 800 },
    { id: "spoon", icon: "🥄", name: "計量杯匙組", cost: 1500 },
    { id: "scale", icon: "⚖️", name: "料理用電子秤", cost: 3000 }
];

// ---- 本系統用到的所有 localStorage key（備份、還原、清除資料共用）----
const STORAGE_KEYS = [
    "points", "pointLog", "rewardDate", "rewardCount", "photoDate", "photoCount", "goalBonus",
    // 舊版測驗資料只用於保留備份，不再提供測驗或發放相關點數。
    "streak", "quizDone", "quizHistory", "redeemed", "mealRecords", "mealTargets", "savedFoods", "records"
];

const MEALS = ["早餐", "午餐", "點心", "晚餐"];

// ---- 小工具 ----
function dateString(d) {
    // 回傳 YYYY-MM-DD（用本地時間，不用 toISOString 以免時區跑掉）
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
}
function getToday() { return dateString(new Date()); }
function getYesterday() {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return dateString(d);
}
function nowText() { return new Date().toLocaleString("zh-TW", { hour12: false }); }

// 使用者輸入的文字放進 innerHTML 前先跳脫，避免被當成 HTML 執行
function escapeHTML(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

function loadNum(key) { return Number(localStorage.getItem(key)) || 0; }
function loadJSON(key, fallback) {
    try {
        const v = JSON.parse(localStorage.getItem(key));
        return v === null || v === undefined ? fallback : v;
    } catch (e) {
        return fallback;
    }
}
function saveJSON(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

// ---- 點數增減 + 寫入點數紀錄 ----
function getPoints() { return loadNum("points"); }

function changePoints(delta, desc) {
    const pts = getPoints() + delta;
    localStorage.setItem("points", pts);

    const log = loadJSON("pointLog", []);
    log.unshift({ time: nowText(), desc: desc, change: delta });
    saveJSON("pointLog", log.slice(0, 200));   // 最多留 200 筆

    refreshNavPoints();
    return pts;
}

// ---- 每日次數（換日自動歸零）----
// name = "reward"（加入紀錄，沿用舊版 key）或 "photo"（附原圖核對）
function getDailyCount(name) {
    if (localStorage.getItem(name + "Date") !== getToday()) return 0;
    return loadNum(name + "Count");
}
function addDailyCount(name, delta) {
    const c = Math.max(0, getDailyCount(name) + (delta === undefined ? 1 : delta));
    localStorage.setItem(name + "Date", getToday());
    localStorage.setItem(name + "Count", c);
    return c;
}

// ---- 連續記錄天數 ----
function getStreak() {
    const s = loadJSON("streak", { lastDate: "", days: 0 });
    // 若最後記錄日不是今天也不是昨天，表示已中斷
    if (s.lastDate !== getToday() && s.lastDate !== getYesterday()) return 0;
    return s.days;
}

// ---- 加入本餐紀錄時呼叫 ----
// 回傳 { msgs: 要顯示的訊息, awarded: { record, photo } 這筆紀錄拿到的點數（刪除時用來扣回）}
function awardForRecord(withCheckedPhoto) {
    const msgs = [];
    const awarded = { record: 0, photo: 0 };

    // 1. 加入紀錄 +10（每日 3 次）
    if (getDailyCount("reward") < RULES.RECORD.dailyLimit) {
        const n = addDailyCount("reward");
        changePoints(RULES.RECORD.points, "加入本餐紀錄");
        awarded.record = RULES.RECORD.points;
        msgs.push("加入紀錄 +" + RULES.RECORD.points + " 點（今日 " + n + "／" + RULES.RECORD.dailyLimit + " 次）");
    } else {
        msgs.push("今日「加入紀錄」集點已達 " + RULES.RECORD.dailyLimit + " 次上限");
    }

    // 2. 附原圖並核對 +5（每日 3 次）
    if (withCheckedPhoto) {
        if (getDailyCount("photo") < RULES.PHOTO_CHECK.dailyLimit) {
            const n = addDailyCount("photo");
            changePoints(RULES.PHOTO_CHECK.points, "附標示原圖並核對");
            awarded.photo = RULES.PHOTO_CHECK.points;
            msgs.push("附原圖核對 +" + RULES.PHOTO_CHECK.points + " 點（今日 " + n + "／" + RULES.PHOTO_CHECK.dailyLimit + " 次）");
        } else {
            msgs.push("今日「附原圖核對」集點已達上限");
        }
    }

    // 3. 連續記錄：今天第一次記錄時更新天數，每滿 7 天 +30
    const s = loadJSON("streak", { lastDate: "", days: 0 });
    const today = getToday();
    if (s.lastDate !== today) {
        s.days = s.lastDate === getYesterday() ? s.days + 1 : 1;
        s.lastDate = today;
        saveJSON("streak", s);
        if (s.days % RULES.STREAK.days === 0) {
            changePoints(RULES.STREAK.points, "連續記錄 " + s.days + " 天");
            msgs.push("🎉 連續記錄 " + s.days + " 天 +" + RULES.STREAK.points + " 點");
        }
    }
    return { msgs: msgs, awarded: awarded };
}

// ---- 刪除紀錄時扣回當初給的點數（避免「加入→刪除」重複刷點）----
// 當天的紀錄會一併歸還每日次數，所以刪掉後重新正確輸入仍可集點
function revokeRecordAward(record) {
    const a = record.awarded;
    if (!a) return 0;
    const total = (a.record || 0) + (a.photo || 0);
    if (total > 0) changePoints(-total, "刪除紀錄「" + record.name + "」扣回");
    if (record.date === getToday()) {
        if (a.record) addDailyCount("reward", -1);
        if (a.photo) addDailyCount("photo", -1);
    }
    return total;
}

// ---- 刪除一筆飲食紀錄（index / history 共用）----
function deleteMealRecord(id) {
    const records = loadJSON("mealRecords", []);
    const r = records.find(function (x) { return x.id === id; });
    if (!r) return null;
    const deducted = revokeRecordAward(r);
    saveJSON("mealRecords", records.filter(function (x) { return x.id !== id; }));
    return { record: r, deducted: deducted };
}

// ---- 第一次設定餐次目標（一次性）----
function awardForGoal() {
    if (localStorage.getItem("goalBonus") === "1") return null;
    localStorage.setItem("goalBonus", "1");
    changePoints(RULES.GOAL.points, "第一次設定餐次目標");
    return "第一次設定餐次目標 +" + RULES.GOAL.points + " 點";
}

// ---- 導覽列右上角的點數 ----
function refreshNavPoints() {
    const el = document.getElementById("navPoints");
    if (el) el.textContent = getPoints();
}
document.addEventListener("DOMContentLoaded", refreshNavPoints);

// ---- PWA：註冊 Service Worker（可加到手機主畫面、離線時仍可開啟）----
if ("serviceWorker" in navigator && location.protocol === "https:") {
    window.addEventListener("load", function () {
        navigator.serviceWorker.register("sw.js").catch(function () { /* 註冊失敗不影響功能 */ });
    });
}
