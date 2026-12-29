/**
 * js/app.js
 * 純淨全離線旅遊 APP 框架主程式（多行程 IndexedDB、.zip 匯入/匯出、可選內層 AES-256-GCM 傳輸加密）
 */
(function () {
  "use strict";

  const APP_DEFAULT_TITLE = "旅遊 APP";
  const DEFAULT_SW_VERSION = "trip-app-pwa-v2.0.0";

  const CATEGORY_META = {
    spot: { label: "景點", cls: "spot" },
    restaurant: { label: "美食 / 餐廳", cls: "restaurant" },
    photo: { label: "攝影點", cls: "spot" },
    transit: { label: "交通節點", cls: "spot" }
  };

  let state = {
    activeTripId: null,
    tripRecord: null,
    data: null,
    assets: {},
    tripsList: [],
    dayIndex: 0,
    activeTab: "itinerary",
    activeMapIndex: 0,
    editingSpotIndex: null,
    insertingIndex: null,
    editingLegIndex: null,
    editingHotelKind: null,
    pendingDecrypt: null,
    exportingTripId: null,
    swReg: null,
    swVersion: DEFAULT_SW_VERSION
  };

  let mapTransform = { scale: 1, x: 0, y: 0 };
  let activeMapBlobUrl = null;

  // --- Utilities ---
  function getLocalTimestampForFilename() {
    const now = new Date();
    const pad = n => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  }

  function formatNowReadable() {
    return new Date().toISOString().slice(0, 16).replace("T", " ");
  }

  function makeTripId() {
    return "trip-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  }

  function sanitizeFilenameSlug(name) {
    const cleaned = String(name || "trip")
      .trim()
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
      .replace(/\s+/g, "_")
      .slice(0, 60);
    return cleaned || "trip";
  }

  function getBasename(p) {
    const norm = window.TripZip.normalizePath(p);
    const parts = norm.split("/");
    return parts[parts.length - 1] || norm;
  }

  function getDirPrefix(p) {
    const norm = window.TripZip.normalizePath(p);
    const idx = norm.lastIndexOf("/");
    return idx === -1 ? "" : norm.slice(0, idx + 1);
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function showImportError(msg) {
    const el = document.getElementById("importError");
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
    } else {
      el.textContent = msg;
      el.hidden = false;
    }
  }

  function revokeActiveMapBlob() {
    if (activeMapBlobUrl) {
      URL.revokeObjectURL(activeMapBlobUrl);
      activeMapBlobUrl = null;
    }
  }

  async function copyText(text, label = "內容") {
    if (!text) {
      showToast("沒有可複製的" + label);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已複製${label}`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(`已複製${label}`);
    }
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function formatShortDate(iso) {
    const s = String(iso || "").trim();
    if (!s) return "";
    return s.replace(/^\d{4}-0?/, "").replace("-0", "/").replace("-", "/");
  }

  function formatDateRange(startDate, endDate) {
    if (startDate && endDate && startDate !== endDate) {
      return `${startDate} ~ ${endDate}`;
    }
    return startDate || endDate || "";
  }

  const createUnplannedLeg = () => ({
    mode: "?",
    duration: "?",
    trainInfo: "",
    reservation: "?",
    status: "unplanned",
    notes: "新增或異動後尚未規劃此段交通"
  });

  function isLegUnplanned(legObj) {
    return (
      legObj.status === "unplanned" ||
      String(legObj.mode).trim() === "?" ||
      String(legObj.duration).trim() === "?" ||
      String(legObj.mode).trim() === ""
    );
  }

  function normalizeTripData(raw) {
    if (!raw || !Array.isArray(raw.days) || raw.days.length === 0) {
      throw new Error("行程 JSON 必須包含非空的 days 陣列");
    }
    const data = JSON.parse(JSON.stringify(raw));
    data.meta = data.meta || {};
    if (!data.meta.title) data.meta.title = APP_DEFAULT_TITLE;
    if (!data.meta.version) data.meta.version = "1.0.0";
    data.excludedSpots = Array.isArray(data.excludedSpots) ? data.excludedSpots : [];
    data.checklist = Array.isArray(data.checklist) ? data.checklist : [];
    data.emergencyNotes = data.emergencyNotes || { contacts: [], scratchpad: "" };
    if (!Array.isArray(data.emergencyNotes.contacts)) data.emergencyNotes.contacts = [];
    if (typeof data.emergencyNotes.scratchpad !== "string") data.emergencyNotes.scratchpad = "";
    data.offlineMaps = Array.isArray(data.offlineMaps) ? data.offlineMaps : [];

    data.days = data.days.map((d, idx) => {
      const stops = Array.isArray(d.stops)
        ? d.stops.map((s, sIdx) => ({
            id: s.id || `d${idx + 1}-s${sIdx + 1}-${Date.now()}`,
            type: CATEGORY_META[s.type] ? s.type : "spot",
            name: String(s.name || "未命名項目"),
            subtitle: String(s.subtitle || ""),
            timeRange: String(s.timeRange || ""),
            address: String(s.address || ""),
            hours: String(s.hours || ""),
            reservation: String(s.reservation || ""),
            mapUrl: String(s.mapUrl || ""),
            notes: String(s.notes || ""),
            checkedIn: Boolean(s.checkedIn)
          }))
        : [];

      const expectedLegs = stops.length + 1;
      const legs = Array.isArray(d.legs)
        ? d.legs.slice(0, expectedLegs).map(l => {
            const mode = String(l?.mode ?? "?");
            const duration = String(l?.duration ?? "?");
            const unplanned =
              l?.status === "unplanned" ||
              mode.trim() === "?" ||
              duration.trim() === "?" ||
              mode.trim() === "";
            return {
              mode: mode || "?",
              duration: duration || "?",
              trainInfo: String(l?.trainInfo || ""),
              reservation: String(l?.reservation || (unplanned ? "?" : "")),
              status: unplanned ? "unplanned" : "planned",
              notes: String(l?.notes || "")
            };
          })
        : [];
      while (legs.length < expectedLegs) {
        legs.push(createUnplannedLeg());
      }

      return {
        day: Number(d.day ?? idx + 1),
        date: String(d.date || ""),
        weekday: String(d.weekday || ""),
        city: String(d.city || "未指定城市"),
        weatherRisk: d.weatherRisk || "low",
        weatherNote: String(d.weatherNote || ""),
        passTip: String(d.passTip || ""),
        departureHotel: {
          name: String(d.departureHotel?.name || "出發旅館"),
          address: String(d.departureHotel?.address || ""),
          note: String(d.departureHotel?.note || "")
        },
        arrivalHotel: {
          name: String(d.arrivalHotel?.name || "入住旅館"),
          address: String(d.arrivalHotel?.address || ""),
          note: String(d.arrivalHotel?.note || "")
        },
        stops,
        legs
      };
    });
    return data;
  }

  function syncTripRecordMeta(record) {
    const d = record.data;
    const title = String(d.meta?.title || "").trim() || APP_DEFAULT_TITLE;
    d.meta.title = title;
    const startDate = String(d.meta?.startDate || d.days[0]?.date || "");
    const endDate = String(d.meta?.endDate || d.days[d.days.length - 1]?.date || "");
    record.title = title;
    record.startDate = startDate;
    record.endDate = endDate;
    record.daysCount = d.days.length;
    record.updatedAt = formatNowReadable();
    d.meta.updatedAt = record.updatedAt;
  }

  async function persistState() {
    if (!state.tripRecord || !state.data) return;
    state.tripRecord.data = state.data;
    state.tripRecord.assets = state.assets || {};
    syncTripRecordMeta(state.tripRecord);
    await window.TripStore.saveTrip(state.tripRecord);
    state.tripsList = await window.TripStore.listTrips();
  }

  // --- Network & Service Worker ---
  function updateNetworkIndicator() {
    const online = navigator.onLine;
    const dot = document.getElementById("networkDot");
    if (dot) {
      dot.classList.toggle("is-offline", !online);
      dot.title = online ? "連線中" : "離線模式（PWA 快取運行中）";
    }
    const libNet = document.getElementById("libraryNetStatus");
    if (libNet) {
      libNet.textContent = online ? "● 線上就緒（支援離線快取）" : "● 離線模式（本地運行中）";
    }
  }

  async function registerServiceWorker() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    try {
      const reg = await navigator.serviceWorker.register("./sw.js");
      state.swReg = reg;
      if (reg.active) {
        const mc = new MessageChannel();
        mc.port1.onmessage = e => {
          if (e.data?.version) {
            state.swVersion = e.data.version;
            const lv = document.getElementById("libraryVersionText");
            if (lv) lv.textContent = state.swVersion;
            if (state.activeTab === "settings" && !document.getElementById("appShell").hidden) {
              renderSettings();
            }
          }
        };
        reg.active.postMessage({ type: "GET_VERSION" }, [mc.port2]);
      }
    } catch (err) {
      console.warn("SW registration skipped:", err);
    }
  }

  // --- ZIP Parsing, Import, Export & Sample Template ---
  function findZipAsset(files, jsonDirPrefix, src) {
    const cleanSrc = window.TripZip.normalizePath(src);
    if (!cleanSrc) return null;
    const base = getBasename(cleanSrc);

    const candidates = [
      window.TripZip.normalizePath(jsonDirPrefix + cleanSrc),
      cleanSrc,
      window.TripZip.normalizePath(jsonDirPrefix + "maps/" + base),
      "maps/" + base
    ];

    for (const c of candidates) {
      if (files.has(c)) {
        return { matchedPath: c, bytes: files.get(c) };
      }
    }

    const lowerBase = base.toLowerCase();
    for (const [k, v] of files.entries()) {
      if (getBasename(k).toLowerCase() === lowerBase) {
        return { matchedPath: k, bytes: v };
      }
    }
    return null;
  }

  function parseTripFromZipFiles(files, sourceFileName) {
    const decoder = new TextDecoder("utf-8");
    const encoder = new TextEncoder();

    const jsonEntries = [];
    for (const key of files.keys()) {
      if (key.toLowerCase().endsWith(".json") && !key.toLowerCase().endsWith("encryption.json")) {
        jsonEntries.push(key);
      }
    }

    if (jsonEntries.length === 0) {
      throw new Error("壓縮檔內找不到行程 JSON 檔（例如 trip.json）。");
    }

    const rankJsonPath = p => {
      const base = getBasename(p).toLowerCase();
      if (base === "trip.json") return 0;
      if (base === "raw_trip_data.json") return 1;
      return 2;
    };
    jsonEntries.sort((a, b) => rankJsonPath(a) - rankJsonPath(b) || a.length - b.length);

    let chosenPath = null;
    let rawObj = null;
    let lastParseErr = "";

    for (const path of jsonEntries) {
      try {
        const text = decoder.decode(files.get(path));
        const parsed = JSON.parse(text);
        if (parsed && Array.isArray(parsed.days) && parsed.days.length > 0) {
          chosenPath = path;
          rawObj = parsed;
          break;
        }
      } catch (err) {
        lastParseErr = err?.message || "JSON parse error";
      }
    }

    if (!rawObj || !chosenPath) {
      throw new Error(
        `壓縮檔內找不到有效的行程 JSON（需包含非空的 days 陣列）。${lastParseErr ? "\n錯誤：" + lastParseErr : ""}`
      );
    }

    const jsonDirPrefix = getDirPrefix(chosenPath);
    const data = normalizeTripData(rawObj);
    const assets = {};
    const usedAssetNames = new Set();

    const allocAssetKey = preferredName => {
      const cleanBase = getBasename(preferredName) || "map.svg";
      let key = `maps/${cleanBase}`;
      if (!usedAssetNames.has(key)) {
        usedAssetNames.add(key);
        return key;
      }
      const dot = cleanBase.lastIndexOf(".");
      const stem = dot > 0 ? cleanBase.slice(0, dot) : cleanBase;
      const ext = dot > 0 ? cleanBase.slice(dot) : "";
      let counter = 2;
      while (usedAssetNames.has(`maps/${stem}_${counter}${ext}`)) {
        counter++;
      }
      key = `maps/${stem}_${counter}${ext}`;
      usedAssetNames.add(key);
      return key;
    };

    data.offlineMaps = data.offlineMaps.map((m, idx) => {
      const next = Object.assign({}, m);
      const src = String(next.src || "").trim();
      const matched = src ? findZipAsset(files, jsonDirPrefix, src) : null;

      if (matched) {
        const assetKey = allocAssetKey(getBasename(matched.matchedPath));
        assets[assetKey] = {
          mimeType: window.TripZip.guessMimeType(matched.matchedPath),
          bytes: matched.bytes
        };
        next.src = `./${assetKey}`;
        delete next.svgContent;
      } else if (typeof next.svgContent === "string" && next.svgContent.trim()) {
        const assetKey = allocAssetKey(`map_${idx + 1}.svg`);
        assets[assetKey] = {
          mimeType: "image/svg+xml",
          bytes: encoder.encode(next.svgContent)
        };
        next.src = `./${assetKey}`;
        delete next.svgContent;
      }
      return next;
    });

    const fallbackTitle = String(sourceFileName || "").replace(/\.zip$/i, "").trim() || "未命名行程";
    if (!rawObj.meta || !rawObj.meta.title) {
      data.meta.title = fallbackTitle;
    }

    const nowStr = formatNowReadable();
    const record = {
      id: makeTripId(),
      title: data.meta.title,
      startDate: String(data.meta.startDate || data.days[0]?.date || ""),
      endDate: String(data.meta.endDate || data.days[data.days.length - 1]?.date || ""),
      daysCount: data.days.length,
      importedAt: nowStr,
      updatedAt: nowStr,
      sourceFileName: String(sourceFileName || ""),
      data,
      assets
    };
    return record;
  }

  async function finishParsedZipImport(innerFiles, fileName) {
    const newRecord = parseTripFromZipFiles(innerFiles, fileName);
    const existingList = await window.TripStore.listTrips();
    const duplicate = existingList.find(
      t => t.title === newRecord.title && t.startDate === newRecord.startDate
    );

    if (duplicate) {
      const overwrite = confirm(
        `行程庫中已存在相同行程：\n「${newRecord.title}」\n\n按「確定」覆蓋更新原有行程；\n按「取消」另存為一筆新行程。`
      );
      if (overwrite) {
        newRecord.id = duplicate.id;
        newRecord.importedAt = duplicate.importedAt || newRecord.importedAt;
      }
    }

    await window.TripStore.saveTrip(newRecord);
    await window.TripStore.requestPersistence();
    state.tripsList = await window.TripStore.listTrips();
    await openTripById(newRecord.id, { resetDay: true });
    showToast(`已匯入：${newRecord.title}（${newRecord.daysCount} 天）`);
  }

  async function handleZipFileImport(file) {
    if (!file) return;
    showImportError("");
    try {
      const buf = await file.arrayBuffer();
      const { files } = await window.TripZip.unzip(buf);
      const encBundle = window.TripZip.findEncryptedBundle(files);

      if (encBundle) {
        state.pendingDecrypt = { encBundle, fileName: file.name };
        document.getElementById("decryptFileName").textContent = file.name;
        document.getElementById("decryptPassword").value = "";
        document.getElementById("decryptPassword").type = "password";
        const errEl = document.getElementById("decryptError");
        errEl.hidden = true;
        errEl.textContent = "";
        openDialog("decryptDialog");
        setTimeout(() => document.getElementById("decryptPassword")?.focus(), 80);
        return;
      }

      await finishParsedZipImport(files, file.name);
    } catch (err) {
      const msg = err?.message || "匯入失敗，請確認檔案為有效的 .zip 壓縮檔。";
      showImportError(msg);
      showToast("匯入失敗");
    }
  }

  function buildZipEntriesFromRecord(record) {
    const cleanData = JSON.parse(JSON.stringify(record.data));
    if (Array.isArray(cleanData.offlineMaps)) {
      cleanData.offlineMaps.forEach(m => {
        if (m && "svgContent" in m) {
          delete m.svgContent;
        }
      });
    }
    const entries = [
      { name: "trip.json", data: JSON.stringify(cleanData, null, 2) }
    ];
    const assets = record.assets || {};
    for (const [assetPath, asset] of Object.entries(assets)) {
      if (asset && asset.bytes) {
        entries.push({
          name: window.TripZip.normalizePath(assetPath),
          data: asset.bytes instanceof Uint8Array ? asset.bytes : new Uint8Array(asset.bytes)
        });
      }
    }
    return entries;
  }

  async function openExportDialog(tripId) {
    const record = (state.tripRecord && state.tripRecord.id === tripId)
      ? state.tripRecord
      : await window.TripStore.getTrip(tripId);
    if (!record) {
      showToast("找不到指定的行程資料");
      return;
    }
    state.exportingTripId = record.id;
    document.getElementById("exportTripTitle").textContent = record.title || APP_DEFAULT_TITLE;
    document.getElementById("exportEncryptToggle").checked = false;
    document.getElementById("exportPwFields").hidden = true;
    document.getElementById("exportPassword").value = "";
    document.getElementById("exportPassword").type = "password";
    document.getElementById("exportPasswordConfirm").value = "";
    const errEl = document.getElementById("exportError");
    errEl.hidden = true;
    errEl.textContent = "";
    openDialog("exportDialog");
  }

  async function runZipExport(mode) {
    const errEl = document.getElementById("exportError");
    errEl.hidden = true;
    errEl.textContent = "";

    const record = (state.tripRecord && state.tripRecord.id === state.exportingTripId)
      ? state.tripRecord
      : await window.TripStore.getTrip(state.exportingTripId);
    if (!record) {
      errEl.textContent = "找不到要匯出的行程資料。";
      errEl.hidden = false;
      return;
    }

    const encrypt = document.getElementById("exportEncryptToggle").checked;
    const pw = document.getElementById("exportPassword").value;
    const pwConfirm = document.getElementById("exportPasswordConfirm").value;

    if (encrypt) {
      if (!window.TripZip.isCryptoAvailable()) {
        errEl.textContent = "此瀏覽器環境不支援 Web Crypto 加密功能（需 HTTPS 或 localhost）。";
        errEl.hidden = false;
        return;
      }
      if (!pw) {
        errEl.textContent = "請輸入加密密碼。";
        errEl.hidden = false;
        return;
      }
      if (pw !== pwConfirm) {
        errEl.textContent = "兩次輸入的密碼不一致。";
        errEl.hidden = false;
        return;
      }
    }

    const dlBtn = document.getElementById("exportDownloadBtn");
    const shBtn = document.getElementById("exportShareBtn");
    dlBtn.disabled = true;
    shBtn.disabled = true;
    dlBtn.textContent = encrypt ? "加密打包中..." : "打包中...";

    try {
      const entries = buildZipEntriesFromRecord(record);
      const blob = encrypt
        ? await window.TripZip.createEncryptedZipBlob(entries, pw)
        : await window.TripZip.createZipBlob(entries);
      const slug = sanitizeFilenameSlug(record.title);
      const suffix = encrypt ? "_encrypted" : "";
      const filename = `${slug}_${getLocalTimestampForFilename()}${suffix}.zip`;

      document.getElementById("exportPassword").value = "";
      document.getElementById("exportPasswordConfirm").value = "";
      closeDialog("exportDialog");

      if (mode === "share" && navigator.share) {
        try {
          const zipFile = new File([blob], filename, { type: "application/zip" });
          if (navigator.canShare && navigator.canShare({ files: [zipFile] })) {
            await navigator.share({ title: record.title, files: [zipFile] });
            showToast(encrypt ? "已分享加密 .zip" : "已分享 .zip");
            return;
          }
        } catch (err) {
          if (err?.name === "AbortError") return;
          // Fallback to download when share gesture expires after async PBKDF2
        }
      }

      triggerBlobDownload(blob, filename);
      showToast(encrypt ? "已匯出加密 .zip" : "已匯出 .zip");
    } catch (err) {
      errEl.textContent = err?.message || "匯出失敗";
      errEl.hidden = false;
    } finally {
      dlBtn.disabled = false;
      shBtn.disabled = false;
      dlBtn.textContent = "下載 .zip";
    }
  }

  async function downloadSampleTripZip() {
    const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 300">
  <rect width="640" height="300" rx="18" fill="#f6f4ef"/>
  <path d="M90 190 Q260 80 340 160 T550 110" fill="none" stroke="#1d5c55" stroke-width="6" stroke-dasharray="10 8" stroke-linecap="round"/>
  <circle cx="90" cy="190" r="14" fill="#1d5c55"/>
  <circle cx="340" cy="160" r="12" fill="#e5a145"/>
  <circle cx="550" cy="110" r="14" fill="#1d5c55"/>
  <text x="90" y="228" text-anchor="middle" font-size="18" font-family="sans-serif" fill="#1c1b18" font-weight="700">出發地</text>
  <text x="340" y="198" text-anchor="middle" font-size="16" font-family="sans-serif" fill="#666259" font-weight="600">轉乘站</text>
  <text x="550" y="148" text-anchor="middle" font-size="18" font-family="sans-serif" fill="#1c1b18" font-weight="700">目的地</text>
  <text x="320" y="48" text-anchor="middle" font-size="20" font-family="sans-serif" fill="#13423d" font-weight="800">範例路線圖（可替換為 SVG / PNG / JPG）</text>
</svg>`;

    const sampleTrip = {
      meta: {
        title: "範例旅程",
        startDate: "2028-05-01",
        endDate: "2028-05-02",
        version: "1.0.0"
      },
      days: [
        {
          day: 1,
          date: "2028-05-01",
          weekday: "週一",
          city: "出發城市",
          weatherRisk: "low",
          weatherNote: "可在這裡記錄季節氣候與穿搭提醒。",
          passTip: "可在這裡記錄交通票券或預訂重點。",
          departureHotel: {
            name: "出發地點 / 旅館",
            address: "範例地址 1 號",
            note: "09:00 出發"
          },
          arrivalHotel: {
            name: "市區範例旅館",
            address: "範例大道 20 號",
            note: "15:00 後可入住"
          },
          stops: [
            {
              id: "sample-d1-s1",
              type: "spot",
              name: "中央公園散策",
              subtitle: "Central Park",
              timeRange: "10:30 - 12:00",
              address: "公園路 1 號",
              hours: "全天開放",
              reservation: "免預訂",
              notes: "範例景點卡片，點擊可編輯或勾選 Check-in。",
              checkedIn: false
            },
            {
              id: "sample-d1-s2",
              type: "restaurant",
              name: "街角小館午餐",
              subtitle: "",
              timeRange: "12:15 - 13:30",
              address: "老街 8 號",
              hours: "11:30 - 20:00",
              reservation: "免預訂",
              notes: "範例美食卡片。",
              checkedIn: false
            }
          ],
          legs: [
            {
              mode: "地鐵",
              duration: "約 20 分",
              trainInfo: "每 10 分一班",
              reservation: "交通卡",
              status: "planned",
              notes: "範例交通資訊，點擊可修改。"
            },
            {
              mode: "步行",
              duration: "約 8 分",
              trainInfo: "",
              reservation: "免預訂",
              status: "planned",
              notes: ""
            },
            {
              mode: "?",
              duration: "?",
              trainInfo: "",
              reservation: "?",
              status: "unplanned",
              notes: "紅色 ? 代表待規劃交通段"
            }
          ]
        },
        {
          day: 2,
          date: "2028-05-02",
          weekday: "週二",
          city: "目的地城市",
          weatherRisk: "medium",
          weatherNote: "早晚溫差較大，建議攜帶薄外套。",
          passTip: "回程前確認車票或航班時間。",
          departureHotel: {
            name: "市區範例旅館",
            address: "範例大道 20 號",
            note: "退房並寄放行李"
          },
          arrivalHotel: {
            name: "返程",
            address: "",
            note: "行程結束"
          },
          stops: [],
          legs: [
            {
              mode: "巴士",
              duration: "約 45 分",
              trainInfo: "每 30 分一班",
              reservation: "免預訂",
              status: "planned",
              notes: "前往下一站或返程車站"
            }
          ]
        }
      ],
      checklist: [
        {
          group: "出發前準備",
          items: [
            { id: "sc-1", text: "[待辦] 確認護照、證件與交通票券", done: false },
            { id: "sc-2", text: "準備行動電源與充電線", done: false }
          ]
        }
      ],
      emergencyNotes: {
        contacts: [
          { label: "緊急聯絡人", value: "+00-000-0000" }
        ],
        scratchpad: "這裡可以隨手記錄訂位代碼或臨時備忘。"
      },
      excludedSpots: [],
      offlineMaps: [
        {
          id: "sample-m1",
          title: "範例路線圖",
          subtitle: "出發地 → 轉乘站 → 目的地",
          src: "./maps/sample_route.svg"
        }
      ]
    };

    try {
      const blob = await window.TripZip.createZipBlob([
        { name: "trip.json", data: JSON.stringify(sampleTrip, null, 2) },
        { name: "maps/sample_route.svg", data: sampleSvg }
      ]);
      triggerBlobDownload(blob, "sample_trip_template.zip");
      showToast("已下載空白範例壓縮檔");
    } catch (err) {
      showToast("範例檔產生失敗：" + (err?.message || "未知錯誤"));
    }
  }

  // --- Screen Switching: Library vs Active Trip ---
  async function renderLibrary() {
    state.tripsList = await window.TripStore.listTrips();
    const listSection = document.getElementById("tripLibrarySection");
    const listEl = document.getElementById("tripLibraryList");
    const countEl = document.getElementById("tripCountText");
    const backBtn = document.getElementById("backToTripBtn");

    const hasActive = Boolean(
      state.activeTripId && state.tripsList.some(t => t.id === state.activeTripId)
    );
    backBtn.hidden = !hasActive;

    countEl.textContent = String(state.tripsList.length);
    if (state.tripsList.length === 0) {
      listSection.hidden = true;
      listEl.innerHTML = "";
      return;
    }

    listSection.hidden = false;
    listEl.innerHTML = state.tripsList
      .map(t => {
        const isActive = t.id === state.activeTripId;
        const range = formatDateRange(t.startDate, t.endDate);
        const metaParts = [];
        if (range) metaParts.push(range);
        metaParts.push(`${t.daysCount} 天`);
        if (t.updatedAt) metaParts.push(`更新：${t.updatedAt}`);
        return `
          <article class="trip-card ${isActive ? "is-active" : ""}">
            <div class="trip-card-main" role="button" tabindex="0" data-open-trip="${escapeHtml(t.id)}">
              <div class="trip-card-title-row">
                <span class="trip-card-title">${escapeHtml(t.title)}</span>
                ${isActive ? `<span class="trip-active-badge">使用中</span>` : ""}
              </div>
              <span class="trip-card-meta">${escapeHtml(metaParts.join(" · "))}</span>
            </div>
            <div class="trip-card-actions">
              <button type="button" class="chip-btn accent-pill" data-open-trip="${escapeHtml(t.id)}">開啟</button>
              <button type="button" class="chip-btn" data-export-trip="${escapeHtml(t.id)}">匯出 .zip</button>
              <button type="button" class="chip-btn danger-pill" data-delete-trip="${escapeHtml(t.id)}">刪除</button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  async function showLibraryScreen() {
    revokeActiveMapBlob();
    showImportError("");
    document.getElementById("appShell").hidden = true;
    document.getElementById("libraryScreen").hidden = false;
    document.title = APP_DEFAULT_TITLE;
    const lv = document.getElementById("libraryVersionText");
    if (lv) lv.textContent = state.swVersion;
    updateNetworkIndicator();
    await renderLibrary();
  }

  async function openTripById(tripId, options = {}) {
    const record = await window.TripStore.getTrip(tripId);
    if (!record || !record.data) {
      await showLibraryScreen();
      return false;
    }
    state.activeTripId = record.id;
    state.tripRecord = record;
    state.data = normalizeTripData(record.data);
    state.assets = record.assets || {};
    state.activeMapIndex = 0;

    if (options.resetDay) {
      state.dayIndex = 0;
      await window.TripStore.setDayIndex(record.id, 0);
    } else {
      const savedIdx = await window.TripStore.getDayIndex(record.id);
      state.dayIndex = Math.min(Math.max(0, savedIdx), state.data.days.length - 1);
    }
    await window.TripStore.setActiveTripId(record.id);

    document.getElementById("libraryScreen").hidden = true;
    document.getElementById("appShell").hidden = false;
    const title = state.data.meta.title || APP_DEFAULT_TITLE;
    document.getElementById("headerTitleText").textContent = title;
    document.title = title;
    updateNetworkIndicator();
    renderAll();
    return true;
  }

  // --- Itinerary Rendering ---
  function countUnplannedLegs() {
    let count = 0;
    state.data.days.forEach(d => d.legs.forEach(l => { if (isLegUnplanned(l)) count++; }));
    return count;
  }

  function renderDayControls() {
    const select = document.getElementById("daySelect");
    const pillsWrap = document.getElementById("dayPills");
    select.innerHTML = "";
    pillsWrap.innerHTML = "";

    state.data.days.forEach((d, idx) => {
      const hasQ = d.legs.some(isLegUnplanned);
      const shortDate = formatShortDate(d.date);
      const wdShort = String(d.weekday || "").replace("週", "");
      const dateLabel = shortDate ? (wdShort ? `${shortDate}(${wdShort})` : shortDate) : "";

      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${hasQ ? "❓ " : ""}D${d.day}${dateLabel ? " · " + dateLabel : ""} · ${d.city}`;
      select.appendChild(opt);

      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "day-pill" + (idx === state.dayIndex ? " active" : "") + (hasQ ? " has-q" : "");
      pill.dataset.dayIdx = String(idx);
      pill.textContent = `${hasQ ? "? " : ""}D${d.day}${shortDate ? " " + shortDate : ""}`;
      pillsWrap.appendChild(pill);
    });

    select.value = String(state.dayIndex);
    document.getElementById("prevDayBtn").disabled = state.dayIndex === 0;
    document.getElementById("nextDayBtn").disabled = state.dayIndex === state.data.days.length - 1;

    const activePill = pillsWrap.querySelector(".day-pill.active");
    if (activePill) {
      activePill.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }

    const qCount = countUnplannedLegs();
    const qBtn = document.getElementById("unplannedJumpBtn");
    if (qCount > 0) {
      qBtn.hidden = false;
      document.getElementById("unplannedCountText").textContent = String(qCount);
    } else {
      qBtn.hidden = true;
    }
  }

  function buildConnectorHtml(legObj, legIdx) {
    const unplanned = isLegUnplanned(legObj);
    const cls = unplanned ? "connector-row unplanned" : "connector-row";
    const mainHtml = unplanned
      ? `<span class="transit-question"><span class="q-circle">?</span> 待規劃交通（點此填寫）</span>`
      : `<span class="transit-main"><span>${escapeHtml(legObj.mode)}</span><span style="color:var(--accent-text);">· ${escapeHtml(legObj.duration)}</span></span>`;

    const subParts = [];
    if (legObj.trainInfo) subParts.push(legObj.trainInfo);
    if (legObj.reservation && legObj.reservation !== "?") subParts.push(legObj.reservation);
    const subText = unplanned ? "已標記為 ? 待補" : (subParts.join(" ｜ ") || "點擊編輯班次與轉乘備註");

    return `
      <div class="${cls}">
        <div class="dashed-track" aria-hidden="true">
          <span class="dashed-dot"></span>
          <span class="dashed-line"></span>
          <span class="dashed-dot"></span>
        </div>
        <div class="connector-content">
          <button type="button" class="transit-pill" data-leg-idx="${legIdx}">
            ${mainHtml}
            <span class="transit-sub">${escapeHtml(subText)}</span>
          </button>
          <button type="button" class="insert-btn" data-insert-idx="${legIdx}">＋ 插入</button>
        </div>
      </div>
    `;
  }

  function renderItinerary() {
    const d = state.data.days[state.dayIndex];
    renderDayControls();

    const metaCard = document.getElementById("dayMetaCard");
    metaCard.dataset.risk = d.weatherRisk;
    const riskLabel =
      d.weatherRisk === "high"
        ? "⚠️ 天候/交通高警戒"
        : d.weatherRisk === "medium"
        ? "🌦️ 局部天候注意"
        : "☀️ 天候風險低";

    const dayHeaderParts = [`Day ${d.day}`];
    if (d.date) dayHeaderParts.push(d.weekday ? `${d.date} (${d.weekday})` : d.date);
    if (d.city) dayHeaderParts.push(d.city);

    metaCard.innerHTML = `
      <div class="meta-header">
        <span class="city-badge">${escapeHtml(dayHeaderParts.join(" · "))}</span>
        <span class="risk-badge ${escapeHtml(d.weatherRisk)}">${riskLabel}</span>
      </div>
      <details class="meta-details" ${d.weatherRisk === "high" ? "open" : ""}>
        <summary>
          <span>查看天氣評估 & 交通預訂提示</span>
          <span>▾</span>
        </summary>
        <div class="meta-body">
          <div><strong>🌤️ 天氣備註：</strong>${escapeHtml(d.weatherNote || "無特別註記")}</div>
          <div><strong>🎫 交通預訂：</strong>${escapeHtml(d.passTip || "無特別註記")}</div>
        </div>
      </details>
    `;

    const timeline = document.getElementById("timeline");
    let html = `
      <article class="node-card hotel-card" role="button" tabindex="0" data-hotel-kind="departure">
        <div class="card-top">
          <span class="kind-tag hotel">🏨 出發旅館</span>
          <span class="time-pill">點擊編輯</span>
        </div>
        <h2 class="node-title">${escapeHtml(d.departureHotel.name)}</h2>
        <p class="node-sub">${escapeHtml(d.departureHotel.address || "未填寫地址")}${d.departureHotel.note ? " ｜ " + escapeHtml(d.departureHotel.note) : ""}</p>
      </article>
    `;

    html += buildConnectorHtml(d.legs[0], 0);

    d.stops.forEach((s, i) => {
      const cat = CATEGORY_META[s.type] || CATEGORY_META.spot;
      const cardCls = `node-card ${cat.cls}-card` + (s.checkedIn ? " is-checked" : "");
      const needsReserve =
        s.reservation &&
        (s.reservation.includes("需") || s.reservation.includes("預約") || s.reservation.includes("搶"));

      html += `
        <article class="${cardCls}" role="button" tabindex="0" data-spot-idx="${i}">
          <div class="card-top">
            <span class="kind-tag ${cat.cls}">${escapeHtml(cat.label)}</span>
            <span class="time-pill">${escapeHtml(s.timeRange || "時間未定")}</span>
          </div>
          <h2 class="node-title">${escapeHtml(s.name)}</h2>
          ${s.subtitle ? `<p class="node-subtitle">${escapeHtml(s.subtitle)}</p>` : ""}
          <p class="node-sub">${escapeHtml(s.notes || "點擊展開詳細資訊、營業時間與備註")}</p>
          ${s.address ? `
            <div class="address-row">
              <span class="address-text">📍 ${escapeHtml(s.address)}</span>
              <button type="button" class="copy-addr-btn" data-copy-addr="${escapeHtml(s.address)}">複製地址</button>
            </div>
          ` : ""}
          <div class="mini-action-row">
            <div class="node-badges">
              ${s.hours ? `<span class="mini-badge">🕒 ${escapeHtml(s.hours)}</span>` : ""}
              ${s.reservation ? `<span class="mini-badge ${needsReserve ? "reserve" : ""}">${needsReserve ? "🎫 " : ""}${escapeHtml(s.reservation)}</span>` : ""}
            </div>
            <button type="button" class="checkin-btn ${s.checkedIn ? "checked" : ""}" data-checkin-idx="${i}">
              ${s.checkedIn ? "✓ 已完成" : "Check-in"}
            </button>
          </div>
        </article>
      `;
      html += buildConnectorHtml(d.legs[i + 1], i + 1);
    });

    html += `
      <article class="node-card hotel-card" role="button" tabindex="0" data-hotel-kind="arrival">
        <div class="card-top">
          <span class="kind-tag hotel">🛏️ 入住旅館</span>
          <span class="time-pill">點擊編輯</span>
        </div>
        <h2 class="node-title">${escapeHtml(d.arrivalHotel.name)}</h2>
        <p class="node-sub">${escapeHtml(d.arrivalHotel.address || "未填寫地址")}${d.arrivalHotel.note ? " ｜ " + escapeHtml(d.arrivalHotel.note) : ""}</p>
      </article>
    `;

    timeline.innerHTML = html;
  }

  // --- Checklist Tab ---
  function getChecklistTagTone(tag) {
    if (tag.includes("搶票") || tag.includes("緊急")) return "tone-urgent";
    if (tag.includes("已開放") || tag.includes("已完成")) return "tone-ready";
    if (tag.includes("入住前") || tag.includes("填寫")) return "tone-hotel";
    if (tag.includes("開放") || tag.includes("待辦")) return "tone-reserve";
    return "tone-neutral";
  }

  function renderChecklistLabelHtml(text) {
    const str = String(text || "");
    const m = str.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (!m) {
      return `<span class="chk-body">${escapeHtml(str)}</span>`;
    }
    const tag = m[1].trim();
    const body = m[2].trim();
    const tone = getChecklistTagTone(tag);
    return `
      <span class="chk-tag-wrap">
        <span class="chk-tag ${tone}">${escapeHtml(tag)}</span>
      </span>
      <span class="chk-body">${escapeHtml(body)}</span>
    `;
  }

  function renderChecklist() {
    const panel = document.getElementById("tab-checklist");
    const groups = state.data.checklist;
    let total = 0;
    let done = 0;
    groups.forEach(g =>
      (g.items || []).forEach(item => {
        total++;
        if (item.done) done++;
      })
    );
    const pct = total ? Math.round((done / total) * 100) : 0;

    let html = `
      <div class="section-card">
        <div class="section-title">
          <span>行前與旅途檢查清單</span>
          <span style="font-size:13px;color:var(--accent-text);">${done} / ${total} (${pct}%)</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      </div>
    `;

    if (groups.length === 0) {
      html += `
        <div class="section-card">
          <p style="margin:0 0 10px;font-size:13px;color:var(--text-muted);">目前尚未建立檢查清單，可以直接新增第一筆待辦項目：</p>
          <div class="add-check-row">
            <input type="text" placeholder="新增待辦項目..." id="firstChecklistInput" />
            <button type="button" class="btn primary" id="addFirstChecklistBtn">新增</button>
          </div>
        </div>
      `;
    } else {
      groups.forEach((g, gIdx) => {
        html += `
          <div class="section-card">
            <h3 class="section-title">${escapeHtml(g.group || "檢查清單")}</h3>
            <div>
              ${(g.items || [])
                .map(
                  (item, iIdx) => `
                <div class="check-row">
                  <input type="checkbox" id="chk-${gIdx}-${iIdx}" data-chk-g="${gIdx}" data-chk-i="${iIdx}" ${item.done ? "checked" : ""} />
                  <label class="check-label ${item.done ? "done" : ""}" for="chk-${gIdx}-${iIdx}">${renderChecklistLabelHtml(item.text)}</label>
                  <button type="button" class="chip-btn" data-del-chk-g="${gIdx}" data-del-chk-i="${iIdx}" aria-label="刪除">✕</button>
                </div>
              `
                )
                .join("")}
            </div>
            <div class="add-check-row">
              <input type="text" placeholder="新增待辦項目..." data-new-chk-input="${gIdx}" />
              <button type="button" class="btn primary" data-add-chk-btn="${gIdx}">新增</button>
            </div>
          </div>
        `;
      });
    }

    panel.innerHTML = html;
  }

  document.getElementById("tab-checklist").addEventListener("change", async e => {
    const chk = e.target.closest("[data-chk-g]");
    if (!chk) return;
    const g = Number(chk.dataset.chkG);
    const i = Number(chk.dataset.chkI);
    state.data.checklist[g].items[i].done = chk.checked;
    await persistState();
    renderChecklist();
  });

  document.getElementById("tab-checklist").addEventListener("click", async e => {
    if (e.target.id === "addFirstChecklistBtn") {
      const inp = document.getElementById("firstChecklistInput");
      const text = inp?.value.trim();
      if (!text) return;
      state.data.checklist.push({
        group: "行前清單",
        items: [{ id: "c-" + Date.now().toString(36), text, done: false }]
      });
      await persistState();
      renderChecklist();
      showToast("已新增待辦項目");
      return;
    }

    const delBtn = e.target.closest("[data-del-chk-g]");
    if (delBtn) {
      const g = Number(delBtn.dataset.delChkG);
      const i = Number(delBtn.dataset.delChkI);
      state.data.checklist[g].items.splice(i, 1);
      await persistState();
      renderChecklist();
      return;
    }

    const addBtn = e.target.closest("[data-add-chk-btn]");
    if (addBtn) {
      const g = Number(addBtn.dataset.addChkBtn);
      const inp = document.querySelector(`[data-new-chk-input="${g}"]`);
      const text = inp?.value.trim();
      if (!text) return;
      state.data.checklist[g].items.push({ id: "c-" + Date.now().toString(36), text, done: false });
      await persistState();
      renderChecklist();
      showToast("已新增待辦項目");
    }
  });

  // --- Notes & Offline Maps Tab ---
  function applyMapTransform() {
    const img = document.getElementById("offlineMapImg");
    if (!img) return;
    img.style.transform = `translate(${mapTransform.x}px, ${mapTransform.y}px) scale(${mapTransform.scale})`;
  }

  function resolveMapImageUrl(curMap) {
    revokeActiveMapBlob();
    if (!curMap) return "";

    const normSrc = window.TripZip.normalizePath(curMap.src || "");
    const assets = state.assets || {};
    let asset = assets[normSrc];
    if (!asset && normSrc) {
      const base = getBasename(normSrc).toLowerCase();
      const matchedKey = Object.keys(assets).find(k => getBasename(k).toLowerCase() === base);
      if (matchedKey) asset = assets[matchedKey];
    }

    if (asset && asset.bytes) {
      const bytes = asset.bytes instanceof Uint8Array ? asset.bytes : new Uint8Array(asset.bytes);
      const mime = asset.mimeType || window.TripZip.guessMimeType(normSrc);
      activeMapBlobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
      return activeMapBlobUrl;
    }

    if (curMap.svgContent) {
      activeMapBlobUrl = URL.createObjectURL(
        new Blob([curMap.svgContent], { type: "image/svg+xml;charset=utf-8" })
      );
      return activeMapBlobUrl;
    }

    return curMap.src || "";
  }

  function renderNotesAndMaps() {
    const panel = document.getElementById("tab-notes");
    const maps = state.data.offlineMaps;
    const curMap = maps[state.activeMapIndex] || maps[0];
    const contacts = state.data.emergencyNotes?.contacts || [];
    const scratchpad = state.data.emergencyNotes?.scratchpad || "";
    const excluded = state.data.excludedSpots || [];
    const mapImgSrc = resolveMapImageUrl(curMap);

    panel.innerHTML = `
      <div class="section-card">
        <h3 class="section-title">離線路線圖（免網路預覽）</h3>
        ${maps.length > 0 ? `
          <div class="map-tabs">
            ${maps
              .map(
                (m, idx) => `
              <button type="button" class="day-pill ${idx === state.activeMapIndex ? "active" : ""}" data-map-idx="${idx}">
                路線圖 ${idx + 1}
              </button>
            `
              )
              .join("")}
          </div>
        ` : ""}
        ${
          curMap
            ? `
          <p style="margin:0 0 8px;font-size:13px;font-weight:700;">${escapeHtml(curMap.title || "")}</p>
          ${curMap.subtitle ? `<p style="margin:0 0 8px;font-size:12px;color:var(--text-muted);">${escapeHtml(curMap.subtitle)}</p>` : ""}
          <div id="mapViewport" class="map-viewport">
            <img id="offlineMapImg" class="map-img" src="${escapeHtml(mapImgSrc)}" alt="${escapeHtml(curMap.title || "離線路線圖")}" />
          </div>
          <div class="map-zoom-controls">
            <button type="button" class="chip-btn" id="mapZoomOut">－ 縮小</button>
            <button type="button" class="chip-btn" id="mapZoomReset">重設</button>
            <button type="button" class="chip-btn accent-pill" id="mapZoomIn">＋ 放大</button>
          </div>
        `
            : `<p style="margin:0;font-size:13px;color:var(--text-muted);">此行程未附帶離線路線圖。</p>`
        }
      </div>

      <div class="section-card">
        <h3 class="section-title">緊急聯絡與備忘筆記</h3>
        <div>
          ${
            contacts.length > 0
              ? contacts
                  .map(
                    c => `
                <div class="contact-row">
                  <span>${escapeHtml(c.label)}</span>
                  <button type="button" class="copy-addr-btn" data-copy-contact="${escapeHtml(c.value)}">${escapeHtml(c.value)} 複製</button>
                </div>
              `
                  )
                  .join("")
              : `<p style="margin:0 0 8px;font-size:13px;color:var(--text-muted);">尚未設定聯絡資訊。</p>`
          }
        </div>
        <div class="field" style="margin-top:12px;">
          <label for="scratchpadInput">旅途隨手筆記（自動存進本機 IndexedDB）</label>
          <textarea id="scratchpadInput" placeholder="記錄訂位代碼、置物櫃位置或靈感...">${escapeHtml(scratchpad)}</textarea>
        </div>
      </div>

      ${
        excluded.length > 0
          ? `
        <div class="section-card">
          <h3 class="section-title">備選 / 未排入行程清單 (${excluded.length})</h3>
          ${excluded
            .map(
              item => `
            <div class="excluded-item">
              <strong>${escapeHtml(item.name)} <span style="color:var(--danger);font-size:12px;">(${escapeHtml(item.category)})</span></strong>
              <span>${escapeHtml(item.reason)}</span>
            </div>
          `
            )
            .join("")}
        </div>
      `
          : ""
      }
    `;

    mapTransform = { scale: 1, x: 0, y: 0 };
    bindMapGestures();
  }

  function bindMapGestures() {
    const vp = document.getElementById("mapViewport");
    if (!vp) return;

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let pinchStartDist = 0;
    let pinchStartScale = 1;

    vp.addEventListener("pointerdown", e => {
      dragging = true;
      startX = e.clientX - mapTransform.x;
      startY = e.clientY - mapTransform.y;
      vp.setPointerCapture(e.pointerId);
    });
    vp.addEventListener("pointermove", e => {
      if (!dragging) return;
      mapTransform.x = e.clientX - startX;
      mapTransform.y = e.clientY - startY;
      applyMapTransform();
    });
    vp.addEventListener("pointerup", () => { dragging = false; });
    vp.addEventListener("pointercancel", () => { dragging = false; });

    vp.addEventListener("touchstart", e => {
      if (e.touches.length === 2) {
        dragging = false;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.hypot(dx, dy);
        pinchStartScale = mapTransform.scale;
      }
    }, { passive: true });

    vp.addEventListener("touchmove", e => {
      if (e.touches.length === 2 && pinchStartDist > 0) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        mapTransform.scale = Math.min(4, Math.max(1, pinchStartScale * (dist / pinchStartDist)));
        applyMapTransform();
      }
    }, { passive: true });
  }

  document.getElementById("tab-notes").addEventListener("click", e => {
    const mapBtn = e.target.closest("[data-map-idx]");
    if (mapBtn) {
      state.activeMapIndex = Number(mapBtn.dataset.mapIdx);
      renderNotesAndMaps();
      return;
    }
    if (e.target.id === "mapZoomIn") {
      mapTransform.scale = Math.min(4, mapTransform.scale + 0.5);
      applyMapTransform();
      return;
    }
    if (e.target.id === "mapZoomOut") {
      mapTransform.scale = Math.max(1, mapTransform.scale - 0.5);
      if (mapTransform.scale === 1) { mapTransform.x = 0; mapTransform.y = 0; }
      applyMapTransform();
      return;
    }
    if (e.target.id === "mapZoomReset") {
      mapTransform = { scale: 1, x: 0, y: 0 };
      applyMapTransform();
      return;
    }
    const copyContact = e.target.closest("[data-copy-contact]");
    if (copyContact) {
      copyText(copyContact.dataset.copyContact, "聯絡方式");
    }
  });

  document.getElementById("tab-notes").addEventListener("input", async e => {
    if (e.target.id === "scratchpadInput") {
      state.data.emergencyNotes.scratchpad = e.target.value;
      await persistState();
    }
  });

  // --- Settings & Backup Tab ---
  function renderSettings() {
    const panel = document.getElementById("tab-settings");
    const jsonPreview = JSON.stringify(state.data, null, 2);
    const mapCount = Object.keys(state.assets || {}).length;
    panel.innerHTML = `
      <div class="section-card">
        <h3 class="section-title">行程壓縮檔 (.zip) 匯出與管理</h3>
        <p style="margin:0 0 10px;font-size:13px;color:var(--text-muted);">
          完整打包目前行程資料與 ${mapCount} 張離線地圖，匯出時可選擇是否啟用內層 AES-256-GCM 傳輸加密。
        </p>
        <div class="row-2" style="margin-bottom:10px;">
          <button type="button" id="openExportZipBtn" class="btn primary">匯出 / 分享 .zip</button>
          <button type="button" id="goLibraryFromSettingsBtn" class="btn">切換 / 管理行程庫</button>
        </div>
        <label class="btn" style="width:100%;cursor:pointer;">
          ＋ 匯入另一份 .zip 行程
          <input type="file" id="settingsZipInput" accept=".zip,application/zip,application/x-zip-compressed" hidden />
        </label>
      </div>

      <div class="section-card">
        <h3 class="section-title">JSON 進階檢視與備份</h3>
        <p style="margin:0 0 10px;font-size:13px;color:var(--text-muted);">
          可單獨複製或下載目前行程的 JSON（不含離線圖片二進位檔）。
        </p>
        <div class="row-2" style="margin-bottom:10px;">
          <button type="button" id="copyJsonBtn" class="btn primary">複製完整 JSON</button>
          <button type="button" id="downloadJsonBtn" class="btn">下載 .json 檔</button>
        </div>
        <div class="row-2" style="margin-bottom:10px;">
          <label class="btn" style="cursor:pointer;">
            匯入 .json 覆蓋目前行程
            <input type="file" id="importFileInput" accept=".json,application/json,text/plain" hidden />
          </label>
          <button type="button" id="shareJsonBtn" class="btn">分享 .json</button>
        </div>
        <div class="field">
          <label for="jsonTextarea">JSON 檢視 / 貼上覆寫</label>
          <textarea id="jsonTextarea" class="json-box" spellcheck="false">${escapeHtml(jsonPreview)}</textarea>
        </div>
        <button type="button" id="applyJsonTextBtn" class="btn primary" style="width:100%;margin-top:10px;">套用上方 JSON 至目前行程</button>
      </div>

      <div class="section-card">
        <h3 class="section-title">離線快取與本機資料</h3>
        <p style="margin:0 0 10px;font-size:13px;color:var(--text-muted);">
          PWA 快取版本：<code>${escapeHtml(state.swVersion)}</code> ｜ 網路狀態：<strong>${navigator.onLine ? "線上" : "離線（本地快取運行中）"}</strong>
        </p>
        <div class="row-2" style="margin-bottom:10px;">
          <button type="button" id="checkUpdateBtn" class="btn">檢查離線快取更新</button>
          <button type="button" id="deleteCurrentTripBtn" class="btn danger">刪除此行程</button>
        </div>
        <button type="button" id="wipeAllBtn" class="btn danger" style="width:100%;">清除所有本機行程（回到空白框架）</button>
      </div>
    `;
  }

  document.getElementById("tab-settings").addEventListener("click", async e => {
    if (e.target.id === "openExportZipBtn") {
      if (state.activeTripId) await openExportDialog(state.activeTripId);
      return;
    }
    if (e.target.id === "goLibraryFromSettingsBtn") {
      await showLibraryScreen();
      return;
    }
    if (e.target.id === "copyJsonBtn") {
      await copyText(JSON.stringify(state.data, null, 2), "完整 JSON");
      return;
    }
    if (e.target.id === "downloadJsonBtn") {
      const slug = sanitizeFilenameSlug(state.data?.meta?.title);
      const blob = new Blob([JSON.stringify(state.data, null, 2)], { type: "application/json;charset=utf-8" });
      triggerBlobDownload(blob, `${slug}_${getLocalTimestampForFilename()}.json`);
      showToast("已匯出 JSON 備份");
      return;
    }
    if (e.target.id === "shareJsonBtn") {
      const jsonStr = JSON.stringify(state.data, null, 2);
      const slug = sanitizeFilenameSlug(state.data?.meta?.title);
      if (navigator.share) {
        try {
          const file = new File([jsonStr], `${slug}_${getLocalTimestampForFilename()}.json`, { type: "application/json" });
          const shareTitle = `${state.data?.meta?.title || APP_DEFAULT_TITLE}備份`;
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ title: shareTitle, files: [file] });
          } else {
            await navigator.share({ title: shareTitle, text: jsonStr });
          }
          return;
        } catch (err) {
          if (err?.name === "AbortError") return;
        }
      }
      showToast("請改用「複製完整 JSON」或「下載 .json」");
      return;
    }
    if (e.target.id === "applyJsonTextBtn") {
      try {
        const parsed = normalizeTripData(JSON.parse(document.getElementById("jsonTextarea").value));
        state.data = parsed;
        state.dayIndex = Math.min(state.dayIndex, state.data.days.length - 1);
        await persistState();
        const title = state.data.meta.title || APP_DEFAULT_TITLE;
        document.getElementById("headerTitleText").textContent = title;
        document.title = title;
        renderAll();
        showToast("已套用並儲存新 JSON！");
      } catch (err) {
        alert("JSON 格式錯誤：\n" + err.message);
      }
      return;
    }
    if (e.target.id === "checkUpdateBtn") {
      if (!navigator.onLine) {
        showToast("目前為離線狀態，持續使用本地快取");
        return;
      }
      if (state.swReg) {
        try {
          await state.swReg.update();
          showToast("已檢查快取版本（若有新版將於重開生效）");
        } catch {
          showToast("無法連線更新，使用現有本地快取");
        }
      } else {
        showToast("Service Worker 未啟用");
      }
      return;
    }
    if (e.target.id === "deleteCurrentTripBtn") {
      if (!state.activeTripId) return;
      if (confirm(`確定從本機刪除行程「${state.data?.meta?.title || ""}」？\n（不會影響您原本保存的 .zip 檔案）`)) {
        await window.TripStore.deleteTrip(state.activeTripId);
        state.activeTripId = null;
        state.tripRecord = null;
        state.data = null;
        state.assets = {};
        await showLibraryScreen();
        showToast("已刪除行程");
      }
      return;
    }
    if (e.target.id === "wipeAllBtn") {
      if (confirm("警告：這將清除此裝置上所有已匯入的行程與編輯紀錄，回到純淨空白的「旅遊 APP」框架！確定繼續？")) {
        await window.TripStore.clearAll();
        state.activeTripId = null;
        state.tripRecord = null;
        state.data = null;
        state.assets = {};
        state.tripsList = [];
        await showLibraryScreen();
        showToast("已清除所有本機行程");
      }
    }
  });

  document.getElementById("tab-settings").addEventListener("change", async e => {
    if (e.target.id === "settingsZipInput") {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) await handleZipFileImport(file);
      return;
    }
    if (e.target.id !== "importFileInput") return;
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = normalizeTripData(JSON.parse(String(reader.result)));
        state.data = parsed;
        state.dayIndex = Math.min(state.dayIndex, state.data.days.length - 1);
        await persistState();
        const title = state.data.meta.title || APP_DEFAULT_TITLE;
        document.getElementById("headerTitleText").textContent = title;
        document.title = title;
        renderAll();
        showToast("已成功匯入 JSON 備份！");
      } catch (err) {
        alert("匯入失敗：" + err.message);
      } finally {
        e.target.value = "";
      }
    };
    reader.readAsText(file, "utf-8");
  });

  // --- Navigation & Tab Switching ---
  function goToDay(idx) {
    if (!state.data || idx < 0 || idx >= state.data.days.length) return;
    state.dayIndex = idx;
    if (state.activeTripId) {
      window.TripStore.setDayIndex(state.activeTripId, idx);
    }
    renderItinerary();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  document.getElementById("openLibraryBtn").addEventListener("click", () => showLibraryScreen());
  document.getElementById("backToTripBtn").addEventListener("click", async () => {
    if (state.activeTripId) {
      await openTripById(state.activeTripId);
    }
  });

  document.getElementById("prevDayBtn").addEventListener("click", () => goToDay(state.dayIndex - 1));
  document.getElementById("nextDayBtn").addEventListener("click", () => goToDay(state.dayIndex + 1));
  document.getElementById("daySelect").addEventListener("change", e => goToDay(Number(e.target.value)));

  document.getElementById("dayPills").addEventListener("click", e => {
    const pill = e.target.closest("[data-day-idx]");
    if (pill) goToDay(Number(pill.dataset.dayIdx));
  });

  document.getElementById("jumpTodayBtn").addEventListener("click", () => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    const todayIso = `${y}-${m}-${d}`;
    const exactIdx = state.data.days.findIndex(day => day.date === todayIso);
    if (exactIdx !== -1) {
      switchTab("itinerary");
      goToDay(exactIdx);
      showToast(`已跳至今日：Day ${state.data.days[exactIdx].day}`);
    } else {
      switchTab("itinerary");
      goToDay(0);
      const firstDay = state.data.days[0]?.date;
      const lastDay = state.data.days[state.data.days.length - 1]?.date;
      const rangeText = firstDay && lastDay ? `${formatShortDate(firstDay)}–${formatShortDate(lastDay)} ` : "";
      showToast(`今天 (${todayIso}) 不在 ${rangeText}行程期間，已跳至 Day 1`);
    }
  });

  document.getElementById("unplannedJumpBtn").addEventListener("click", () => {
    const days = state.data.days;
    for (let offset = 1; offset <= days.length; offset++) {
      const idx = (state.dayIndex + offset) % days.length;
      if (days[idx].legs.some(isLegUnplanned)) {
        switchTab("itinerary");
        goToDay(idx);
        showToast(`已跳至 Day ${days[idx].day}（有紅色 ? 待規劃交通）`);
        return;
      }
    }
  });

  function switchTab(tabName) {
    state.activeTab = tabName;
    if (tabName !== "notes") revokeActiveMapBlob();
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === tabName));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === `tab-${tabName}`));
    document.getElementById("dayControlsWrap").hidden = tabName !== "itinerary";

    if (tabName === "itinerary") renderItinerary();
    if (tabName === "checklist") renderChecklist();
    if (tabName === "notes") renderNotesAndMaps();
    if (tabName === "settings") renderSettings();
    window.scrollTo({ top: 0 });
  }

  document.querySelector(".bottom-tabs").addEventListener("click", e => {
    const btn = e.target.closest("[data-tab]");
    if (btn) switchTab(btn.dataset.tab);
  });

  // --- Library Screen & Import/Export Dialog Bindings ---
  document.getElementById("zipImportInput").addEventListener("change", async e => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) await handleZipFileImport(file);
  });

  const dropZone = document.getElementById("zipDropZone");
  ["dragenter", "dragover"].forEach(evtName => {
    dropZone.addEventListener(evtName, e => {
      e.preventDefault();
      dropZone.classList.add("is-dragover");
    });
  });
  ["dragleave", "drop"].forEach(evtName => {
    dropZone.addEventListener(evtName, e => {
      e.preventDefault();
      dropZone.classList.remove("is-dragover");
    });
  });
  dropZone.addEventListener("drop", async e => {
    const file = e.dataTransfer?.files?.[0];
    if (file) await handleZipFileImport(file);
  });

  document.getElementById("downloadSampleZipBtn").addEventListener("click", downloadSampleTripZip);

  document.getElementById("tripLibraryList").addEventListener("click", async e => {
    const delBtn = e.target.closest("[data-delete-trip]");
    if (delBtn) {
      const id = delBtn.dataset.deleteTrip;
      const info = state.tripsList.find(t => t.id === id);
      if (confirm(`確定從本機刪除行程「${info?.title || ""}」？\n（不會影響您原本保存的 .zip 檔案）`)) {
        await window.TripStore.deleteTrip(id);
        if (state.activeTripId === id) {
          state.activeTripId = null;
          state.tripRecord = null;
          state.data = null;
          state.assets = {};
        }
        await renderLibrary();
        showToast("已刪除行程");
      }
      return;
    }

    const expBtn = e.target.closest("[data-export-trip]");
    if (expBtn) {
      await openExportDialog(expBtn.dataset.exportTrip);
      return;
    }

    const openEl = e.target.closest("[data-open-trip]");
    if (openEl) {
      await openTripById(openEl.dataset.openTrip);
    }
  });

  document.getElementById("toggleDecryptPwBtn").addEventListener("click", () => {
    const inp = document.getElementById("decryptPassword");
    inp.type = inp.type === "password" ? "text" : "password";
  });

  document.getElementById("decryptForm").addEventListener("submit", async e => {
    e.preventDefault();
    const errEl = document.getElementById("decryptError");
    const btn = document.getElementById("decryptSubmitBtn");
    const pw = document.getElementById("decryptPassword").value;
    const pending = state.pendingDecrypt;

    if (!pending) {
      closeDialog("decryptDialog");
      return;
    }

    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = "解密中...";

    try {
      const innerBytes = await window.TripZip.decryptZipBundle(pending.encBundle, pw);
      const { files } = await window.TripZip.unzip(innerBytes);
      document.getElementById("decryptPassword").value = "";
      state.pendingDecrypt = null;
      closeDialog("decryptDialog");
      await finishParsedZipImport(files, pending.fileName);
    } catch (err) {
      errEl.textContent = err?.message || "解密失敗，請確認密碼是否正確。";
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = "解密並匯入";
    }
  });

  document.getElementById("exportEncryptToggle").addEventListener("change", e => {
    const fields = document.getElementById("exportPwFields");
    fields.hidden = !e.target.checked;
    document.getElementById("exportError").hidden = true;
    if (e.target.checked) {
      setTimeout(() => document.getElementById("exportPassword")?.focus(), 50);
    } else {
      document.getElementById("exportPassword").value = "";
      document.getElementById("exportPasswordConfirm").value = "";
    }
  });

  document.getElementById("toggleExportPwBtn").addEventListener("click", () => {
    const inp = document.getElementById("exportPassword");
    inp.type = inp.type === "password" ? "text" : "password";
  });

  document.getElementById("exportForm").addEventListener("submit", async e => {
    e.preventDefault();
    await runZipExport("download");
  });

  document.getElementById("exportShareBtn").addEventListener("click", async () => {
    await runZipExport("share");
  });

  // --- Timeline Interactions & Modals ---
  function openDialog(id) { document.getElementById(id).showModal(); }
  function closeDialog(id) {
    document.getElementById(id).close();
    if (id === "decryptDialog") {
      state.pendingDecrypt = null;
      document.getElementById("decryptPassword").value = "";
    }
    if (id === "exportDialog") {
      state.exportingTripId = null;
      document.getElementById("exportPassword").value = "";
      document.getElementById("exportPasswordConfirm").value = "";
    }
  }

  // 禁止點擊背景遮罩或誤按 Esc 關閉編輯視窗，需明確點擊「取消 / ✕ / 儲存 / 刪除」
  document.querySelectorAll("dialog").forEach(dlg => {
    dlg.addEventListener("cancel", e => e.preventDefault());
  });
  document.querySelectorAll("[data-close]").forEach(btn => {
    btn.addEventListener("click", () => closeDialog(btn.dataset.close));
  });

  document.getElementById("timeline").addEventListener("click", async e => {
    const copyBtn = e.target.closest("[data-copy-addr]");
    if (copyBtn) {
      e.stopPropagation();
      await copyText(copyBtn.dataset.copyAddr, "地址");
      return;
    }

    const chkBtn = e.target.closest("[data-checkin-idx]");
    if (chkBtn) {
      e.stopPropagation();
      const idx = Number(chkBtn.dataset.checkinIdx);
      const stop = state.data.days[state.dayIndex].stops[idx];
      stop.checkedIn = !stop.checkedIn;
      await persistState();
      renderItinerary();
      showToast(stop.checkedIn ? `✓ 已打卡：${stop.name}` : "已取消完成標記");
      return;
    }

    const insertBtn = e.target.closest("[data-insert-idx]");
    if (insertBtn) {
      state.insertingIndex = Number(insertBtn.dataset.insertIdx);
      document.getElementById("addForm").reset();
      document.getElementById("addType").value = "restaurant";
      openDialog("addDialog");
      return;
    }

    const legBtn = e.target.closest("[data-leg-idx]");
    if (legBtn) {
      const idx = Number(legBtn.dataset.legIdx);
      state.editingLegIndex = idx;
      const l = state.data.days[state.dayIndex].legs[idx];
      document.getElementById("legMode").value = l.mode;
      document.getElementById("legDuration").value = l.duration;
      document.getElementById("legTrainInfo").value = l.trainInfo;
      document.getElementById("legReservation").value = l.reservation;
      document.getElementById("legNotes").value = l.notes;
      openDialog("legDialog");
      return;
    }

    const spotCard = e.target.closest("[data-spot-idx]");
    if (spotCard) {
      const idx = Number(spotCard.dataset.spotIdx);
      state.editingSpotIndex = idx;
      const d = state.data.days[state.dayIndex];
      const s = d.stops[idx];
      document.getElementById("spotType").value = s.type;
      document.getElementById("spotTime").value = s.timeRange;
      document.getElementById("spotName").value = s.name;
      document.getElementById("spotSubtitle").value = s.subtitle || "";
      document.getElementById("spotAddress").value = s.address;
      document.getElementById("spotHours").value = s.hours;
      document.getElementById("spotReservation").value = s.reservation;
      document.getElementById("spotNotes").value = s.notes;
      document.getElementById("moveUpBtn").disabled = idx === 0;
      document.getElementById("moveDownBtn").disabled = idx === d.stops.length - 1;

      const mapLink = document.getElementById("spotMapLink");
      mapLink.href =
        s.mapUrl ||
        `https://maps.apple.com/?q=${encodeURIComponent((s.name || "") + " " + (s.address || ""))}`;
      openDialog("spotDialog");
      return;
    }

    const hotelCard = e.target.closest("[data-hotel-kind]");
    if (hotelCard) {
      const kind = hotelCard.dataset.hotelKind;
      state.editingHotelKind = kind;
      const d = state.data.days[state.dayIndex];
      const h = kind === "departure" ? d.departureHotel : d.arrivalHotel;
      document.getElementById("hotelDialogTitle").textContent = kind === "departure" ? "編輯出發旅館" : "編輯入住旅館";
      document.getElementById("hotelName").value = h.name;
      document.getElementById("hotelAddress").value = h.address;
      document.getElementById("hotelNote").value = h.note;
      openDialog("hotelDialog");
    }
  });

  document.getElementById("dialogCopyAddrBtn").addEventListener("click", () => {
    copyText(document.getElementById("spotAddress").value.trim(), "地址");
  });

  document.getElementById("spotForm").addEventListener("submit", async e => {
    e.preventDefault();
    const s = state.data.days[state.dayIndex].stops[state.editingSpotIndex];
    s.type = document.getElementById("spotType").value;
    s.timeRange = document.getElementById("spotTime").value.trim();
    s.name = document.getElementById("spotName").value.trim() || "未命名項目";
    s.subtitle = document.getElementById("spotSubtitle").value.trim();
    s.address = document.getElementById("spotAddress").value.trim();
    s.hours = document.getElementById("spotHours").value.trim();
    s.reservation = document.getElementById("spotReservation").value.trim();
    s.notes = document.getElementById("spotNotes").value.trim();
    await persistState();
    closeDialog("spotDialog");
    renderItinerary();
    showToast("已儲存並同步至本機資料庫");
  });

  async function moveSpot(delta) {
    const d = state.data.days[state.dayIndex];
    const idx = state.editingSpotIndex;
    const target = idx + delta;
    if (target < 0 || target >= d.stops.length) return;
    [d.stops[idx], d.stops[target]] = [d.stops[target], d.stops[idx]];
    const minIdx = Math.min(idx, target);
    d.legs[minIdx] = createUnplannedLeg();
    d.legs[minIdx + 1] = createUnplannedLeg();
    d.legs[minIdx + 2] = createUnplannedLeg();
    await persistState();
    closeDialog("spotDialog");
    renderItinerary();
    showToast("已移動位置，相鄰交通標記為紅色 ?");
  }

  document.getElementById("moveUpBtn").addEventListener("click", () => moveSpot(-1));
  document.getElementById("moveDownBtn").addEventListener("click", () => moveSpot(1));

  document.getElementById("deleteSpotBtn").addEventListener("click", async () => {
    const d = state.data.days[state.dayIndex];
    const idx = state.editingSpotIndex;
    if (!confirm(`確定刪除「${d.stops[idx].name}」？前後交通將設為紅色 ?`)) return;
    d.stops.splice(idx, 1);
    d.legs.splice(idx, 2, createUnplannedLeg());
    await persistState();
    closeDialog("spotDialog");
    renderItinerary();
    showToast("已刪除，相鄰交通標記為 ?");
  });

  document.getElementById("addForm").addEventListener("submit", async e => {
    e.preventDefault();
    const d = state.data.days[state.dayIndex];
    const insertAt = state.insertingIndex;
    d.stops.splice(insertAt, 0, {
      id: "user-" + Date.now().toString(36),
      type: document.getElementById("addType").value,
      name: document.getElementById("addName").value.trim() || "未命名項目",
      subtitle: "",
      timeRange: document.getElementById("addTime").value.trim(),
      address: document.getElementById("addAddress").value.trim(),
      hours: document.getElementById("addHours").value.trim(),
      reservation: "待確認",
      mapUrl: "",
      notes: document.getElementById("addNotes").value.trim(),
      checkedIn: false
    });
    d.legs.splice(insertAt, 1, createUnplannedLeg(), createUnplannedLeg());
    await persistState();
    closeDialog("addDialog");
    renderItinerary();
    showToast("已插入！前後交通自動標記為紅色 ?");
  });

  document.getElementById("legForm").addEventListener("submit", async e => {
    e.preventDefault();
    const d = state.data.days[state.dayIndex];
    const mode = document.getElementById("legMode").value.trim() || "?";
    const duration = document.getElementById("legDuration").value.trim() || "?";
    const isQ = mode === "?" || duration === "?";
    d.legs[state.editingLegIndex] = {
      mode,
      duration,
      trainInfo: document.getElementById("legTrainInfo").value.trim(),
      reservation: document.getElementById("legReservation").value.trim() || (isQ ? "?" : ""),
      status: isQ ? "unplanned" : "planned",
      notes: document.getElementById("legNotes").value.trim()
    };
    await persistState();
    closeDialog("legDialog");
    renderItinerary();
    showToast(isQ ? "已設為紅色 ? 待規劃" : "已儲存交通資訊");
  });

  document.getElementById("markUnplannedBtn").addEventListener("click", async () => {
    state.data.days[state.dayIndex].legs[state.editingLegIndex] = createUnplannedLeg();
    await persistState();
    closeDialog("legDialog");
    renderItinerary();
    showToast("已標記為紅色 ? 待規劃");
  });

  document.getElementById("hotelForm").addEventListener("submit", async e => {
    e.preventDefault();
    const d = state.data.days[state.dayIndex];
    const h = state.editingHotelKind === "departure" ? d.departureHotel : d.arrivalHotel;
    h.name = document.getElementById("hotelName").value.trim() || "未命名旅館";
    h.address = document.getElementById("hotelAddress").value.trim();
    h.note = document.getElementById("hotelNote").value.trim();
    await persistState();
    closeDialog("hotelDialog");
    renderItinerary();
    showToast("已更新旅館資訊");
  });

  function renderAll() {
    switchTab(state.activeTab);
  }

  // --- Bootstrap ---
  async function init() {
    updateNetworkIndicator();
    window.addEventListener("online", updateNetworkIndicator);
    window.addEventListener("offline", updateNetworkIndicator);

    registerServiceWorker();

    state.tripsList = await window.TripStore.listTrips();
    const activeId = await window.TripStore.getActiveTripId();
    if (activeId) {
      const opened = await openTripById(activeId);
      if (opened) return;
    }
    await showLibraryScreen();
  }

  init();
})();
