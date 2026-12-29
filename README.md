# 旅遊 APP（全離線個人行程 PWA 框架）

純淨、零後端、零第三方依賴的全離線旅遊行程管理 Progressive Web App（PWA）。  
本專案**不包含任何預設行程資料**；未匯入壓縮檔前僅顯示乾淨的「旅遊 APP」空殼與行程庫畫面。使用者只需在手機上匯入 `.zip` 行程壓縮檔，即可完整離線檢視、編輯與打卡。

---

## 主要特色

- **純淨框架、資料全在本地**：行程與離線地圖僅儲存於使用者裝置的 IndexedDB，不經過任何伺服器。
- **多行程管理（行程庫）**：支援同時保存多趟行程，可自由切換、個別匯出或刪除。
- **`.zip` 直接匯入與匯出**：內建瀏覽器原生離線解壓縮與打包（零外部套件），支援 `trip.json` 與離線地圖（`.svg` / `.png` / `.jpg` / `.webp` / `.gif`）。
- **可選傳輸加密（內層 AES-256-GCM）**：
  - 未加密 `.zip`：選擇後直接匯入檢視。
  - 加密 `.zip`：採內層 PBKDF2-HMAC-SHA256 + AES-256-GCM 加密（保護傳輸過程）；匯入時僅要求輸入一次密碼解密，解密後直接存入本機，不保留 App 上鎖畫面。
  - 打包腳本 `pack_trip.py` 與 App 匯出功能皆支援選擇性開啟加密。
- **單手友善卡片介面**：含行程時間軸、交通銜接（虛線與紅色 `?` 待規劃提示）、Check-in 打卡、檢查清單、可縮放離線路線圖、備忘錄與 JSON 進階檢視。

---

## 檔案結構

```text
├── index.html          # 主頁面（行程庫歡迎畫面 + 四分頁 PWA + 匯入解密/匯出對話框）
├── css/style.css       # 手機單手卡片式樣式（含深淺色模式與安全區適配）
├── js/
│   ├── zip.js          # 零依賴離線 .zip 解壓/打包與 Web Crypto AES-256-GCM 工具
│   ├── storage.js      # 多行程 IndexedDB 持久化儲存層
│   └── app.js          # 行程庫、行程流、清單、離線圖、匯入/匯出主程式
├── assets/
│   └── icon.svg / icon-*.png   # 中性指南針 PWA 圖示
├── manifest.json       # PWA 設定（standalone 獨立視窗模式）
├── sw.js               # Cache-First 離線 Service Worker
├── pack_trip.py        # 電腦端打包腳本（支援未加密或 --encrypt 內層 AES-256-GCM）
└── .gitignore          # 排除個人行程 JSON、離線地圖、CSV 與 .zip 壓縮檔
```

---

## `.zip` 壓縮檔格式說明

### 1. 一般（未加密）`.zip`

```text
my_trip.zip
├── trip.json              # 必填：行程主資料（需含非空的 days 陣列）
└── maps/                  # 選填：離線路線圖資料夾
    ├── route_01.svg       # 支援 .svg / .png / .jpg / .jpeg / .webp / .gif
    └── route_02.png
```

也可直接在 App 首頁點擊 **「下載空白範例 (.zip)」** 取得完整可修改的範本。

### 2. 加密 `.zip`（可選傳輸加密）

外層為標準未加密 `.zip`，內含兩個檔案：
- `encryption.json`：加密參數（`format: "trip-app-encrypted-zip"`、`PBKDF2-SHA256`、`AES-256-GCM`、`salt`、`iv`）。
- `payload.enc`：加密後的內層 `.zip` 密文（含 16-byte GCM authentication tag）。

> **提示**：支援 macOS Finder 壓縮產生的資料夾包裝與 `__MACOSX/` 過濾，但請勿使用傳統 PKZIP 密碼壓縮；若需加密請使用 `pack_trip.py --encrypt` 或 App 內建的匯出加密選項。

---

## 使用 `pack_trip.py` 打包行程

`pack_trip.py` **僅需 Python 3 標準庫**即可執行（若環境另有安裝 `cryptography` 套件會自動優先加速）。

```bash
# 打包為一般（未加密）.zip
python3 pack_trip.py -i my_trip.json -o my_trip.zip

# 指定額外地圖資料夾
python3 pack_trip.py -i my_trip.json --maps-dir ./my_maps -o my_trip.zip

# 啟用內層 AES-256-GCM 傳輸加密（建議互動式輸入密碼，不留終端機歷史）
python3 pack_trip.py -i my_trip.json -o my_trip_enc.zip --encrypt
```

打包完成後，透過 AirDrop、iCloud Drive、雲端硬碟或傳輸線將 `.zip` 存入手機「檔案」即可在旅遊 APP 中匯入。

---

## 本機預覽與測試

在專案根目錄啟動靜態伺服器（建議，以完整支援 Service Worker 與 Web Crypto）：

```bash
python3 -m http.server 8080
```

接著開啟 `http://localhost:8080`。

---

## GitHub Pages 部署與手機離線安裝

1. 確認 `.gitignore` 已生效，個人行程檔與 `.zip` 不會進入版本控制：
   ```bash
   git status
   ```
2. 推送純淨框架到 GitHub，並至 **Settings → Pages** 選擇 `Deploy from a branch` → `main` / `/ (root)` → **Save**。
3. 在手機瀏覽器（iPhone **Safari** 或 Android **Chrome**）開啟部署網址，選擇 **「加入主畫面」**。
4. 從主畫面開啟旅遊 APP，匯入 `.zip` 壓縮檔（加密檔於匯入時輸入一次密碼解密）。
5. 匯入完成後可開啟**飛航模式**實測：行程、離線地圖、Check-in、清單與隨手筆記皆可 100% 離線使用。
