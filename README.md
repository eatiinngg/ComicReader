# 離線漫畫閱覽器 PWA（Offline Comic Reader）

專為 **iPhone Safari** 優化的純前端離線漫畫閱覽器 PWA（Progressive Web App）。完全不需要後端伺服器、零建置工具（Zero-build），所有壓縮檔解壓、圖片儲存與閱讀進度皆在手機瀏覽器本機端完成。

🔗 **線上使用（GitHub Pages）**：https://eatiinngg.github.io/ComicReader/

---

## 主要功能

### 1. 多重匯入與智慧書櫃（相容 iOS 檔案 App）
- **多格式壓縮檔匯入**：支援 `.zip` / `.cbz`（JSZip 高速解壓）與 `.7z` / `.cb7` / `.rar` / `.cbr`（內建單執行緒 `libarchive.js` WebAssembly 引擎，無需特殊伺服器標頭即可離線解壓）。
- **資料夾與多選圖片匯入**：提供資料夾選擇器（`webkitdirectory`）與「多選圖片」備用按鈕，自動過濾支援圖片格式（`.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`）並忽略系統隱藏檔（如 `__MACOSX`、`.DS_Store`、`._*`、`Thumbs.db`）。
- **自然排序（Natural Sort）**：依「完整路徑＋檔名」進行自然排序（確保 `2.jpg` 排在 `10.jpg` 前、`ch2` 排在 `ch10` 前），多層子資料夾自動依序合併閱讀。
- **書櫃整理**：
  - 單頁分塊儲存於本機 **IndexedDB**，完整保留封面縮圖、閱讀進度與總頁數。
  - 支援 **星號釘選最愛**（自動置頂）、**重新命名書本**、**刪除單本** 與 **一鍵清除資料／檢查更新**。

### 2. iPhone Safari 沉浸式閱讀體驗
- **雙閱讀模式（每本書獨立記憶）**：
  - **單頁模式**：支援左右點擊翻頁、左右滑動手勢，並提供 **日漫右翻（RTL）** 與 **美漫左翻（LTR）** 切換。
  - **條漫模式**：垂直無縫連續捲動，動態鎖定每頁自然高寬比防止捲動跳動。
- **嚴格記憶體控管（防 Safari 閃退）**：透過 `URL.createObjectURL()` 僅載入「當前頁 ± 2 頁」（最多 5 張圖片），翻離範圍後即時呼叫 `URL.revokeObjectURL()` 釋放記憶體。
- **安全區域與原生手勢**：完整適配 iPhone 瀏海／動態島（`env(safe-area-inset-*)`），預設暗黑深色模式，點擊畫面中央平滑隱藏／顯示上下工具列，並保留原生雙指縮放（放大時自動暫停誤觸翻頁）。
- **輕量護眼與貼心小功能**：
  - **深夜軟體調光（30%–100%）** 與 **護眼暖色濾鏡**（純 CSS 遮罩，零效能負擔）。
  - **常駐極簡頁碼小角標**（隱藏工具列時於右下角淡顯示頁數，可開關）。
  - 閱讀中可一鍵 **將目前頁面設為本書封面**。

### 3. 完全離線與自動更新
- 透過 Service Worker 預先快取 App Shell、圖示、JSZip 與 `libarchive.wasm`，開啟飛航模式亦可啟動並匯入本機檔案。
- 核心程式碼採 **Network-First** 策略，有網路時自動抓最新版、離線時秒讀快取，並於設定視窗提供版本號與手動「檢查並套用最新版本」按鈕。

---

## 在 iPhone Safari 安裝為全螢幕 App

1. 使用 iPhone 內建 **Safari** 開啟 https://eatiinngg.github.io/ComicReader/。
2. 等待畫面上方顯示 **「離線快取已就緒」**。
3. 點擊 Safari 底部「**分享**」按鈕 → 選擇「**加入主畫面**」。
4. 之後直接從主畫面圖示開啟，即可全螢幕（Standalone）且完全離線閱讀。

> **隱私提醒**：所有匯入的漫畫檔案與閱讀紀錄皆只存在於您手機瀏覽器的本機 IndexedDB 中，不會上傳至任何外部伺服器。

---

## 電腦端批次無損轉檔工具（`.7z` / `.rar` → `.cbz`）

若您手邊有體積較大的 `.7z` 或 `.rar` 漫畫（例如超過 200 MB 的高壓縮固實檔），建議先在 Windows 電腦無損轉為 `ZIP_STORED` 模式的 `.cbz`（圖片不重壓、畫質 100% 相同），在 iPhone Safari 匯入速度最快且最省記憶體：

- **拖曳使用（最簡單）**：直接將 `.7z` / `.rar` 檔案或整個漫畫資料夾拖曳到 `tools/7z批次轉cbz.bat` 上放開即可。
- **指令列使用**：
  ```powershell
  python tools\convert_7z_to_cbz.py "D:\你的漫畫資料夾" --recursive
  ```
- 轉換結果會輸出在原資料夾內的 `CBZ_輸出` 子資料夾，**完全不會修改或刪除原始壓縮檔**。

---

## 專案檔案結構

```text
.
├── index.html                   # 主程式入口（書櫃、閱讀器、設定視窗）
├── style.css                    # iOS 暗黑模式、安全區域與動畫樣式
├── app.js                       # IndexedDB、自然排序、匯入器與閱讀器核心
├── manifest.json                # PWA Manifest 設定
├── sw.js                        # Service Worker（離線快取與自動更新）
├── .nojekyll                    # 停用 GitHub Pages Jekyll 建置
├── icons/                       # SVG 原始檔與 180/192/512px PNG 圖示
├── vendor/libarchive/           # libarchive.js 單執行緒 WASM 解壓引擎
└── tools/                       # Windows 批次無損 7z/rar 轉 cbz 工具
```

---

## 自行部署（Zero-build）

本專案無需任何打包步驟，直接部署靜態檔案即可（需 HTTPS 環境以啟用 Service Worker）：

- **GitHub Pages**：Fork 或推送至 Public Repository → **Settings → Pages** → 選擇 `main` 分支 `/ (root)` → **Save**。
- **Netlify / Cloudflare Pages**：直接連接 Repository 或將整個資料夾拖曳至 Netlify Drop 即可上線。

---

## 第三方開源套件

- [JSZip](https://stuk.github.io/jszip/)（MIT / GPLv3）— 瀏覽器端 ZIP/CBZ 解壓
- [libarchive.js](https://github.com/nika-begiashvili/libarchivejs)（MIT）— 瀏覽器端 7z/RAR WebAssembly 解壓引擎
