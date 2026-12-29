/**
 * js/storage.js
 * 多行程 IndexedDB 持久化儲存層（含記憶體降級備援）
 */
(function (global) {
  "use strict";

  const DB_NAME = "trip_app_idb";
  const DB_VERSION = 1;
  const TRIPS_STORE = "trips";
  const PREFS_STORE = "prefs";
  const ACTIVE_TRIP_KEY = "activeTripId";
  const DAY_INDEX_MAP_KEY = "dayIndexMap";

  let dbPromise = null;
  const memTrips = new Map();
  const memPrefs = new Map();

  function openDatabase() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TRIPS_STORE)) {
          db.createObjectStore(TRIPS_STORE, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(PREFS_STORE)) {
          db.createObjectStore(PREFS_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error("無法開啟 IndexedDB"));
      };
    });
    return dbPromise;
  }

  function toSummary(rec) {
    return {
      id: rec.id,
      title: rec.title || rec.data?.meta?.title || "未命名行程",
      startDate: rec.startDate || rec.data?.meta?.startDate || "",
      endDate: rec.endDate || rec.data?.meta?.endDate || "",
      daysCount: Number(rec.daysCount ?? rec.data?.days?.length ?? 0),
      importedAt: rec.importedAt || "",
      updatedAt: rec.updatedAt || rec.importedAt || "",
      sourceFileName: rec.sourceFileName || ""
    };
  }

  async function prefGet(key) {
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFS_STORE, "readonly");
        const req = tx.objectStore(PREFS_STORE).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return memPrefs.has(key) ? memPrefs.get(key) : null;
    }
  }

  async function prefSet(key, value) {
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFS_STORE, "readwrite");
        const req = tx.objectStore(PREFS_STORE).put(value, key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch {
      memPrefs.set(key, value);
    }
  }

  async function listTrips() {
    try {
      const db = await openDatabase();
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction(TRIPS_STORE, "readonly");
        const req = tx.objectStore(TRIPS_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      return rows
        .map(toSummary)
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    } catch {
      return Array.from(memTrips.values())
        .map(toSummary)
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    }
  }

  async function getTrip(id) {
    if (!id) return null;
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(TRIPS_STORE, "readonly");
        const req = tx.objectStore(TRIPS_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return memTrips.get(id) || null;
    }
  }

  async function saveTrip(record) {
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(TRIPS_STORE, "readwrite");
        const req = tx.objectStore(TRIPS_STORE).put(record);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch {
      memTrips.set(record.id, record);
    }
    return record;
  }

  async function deleteTrip(id) {
    if (!id) return;
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(TRIPS_STORE, "readwrite");
        const req = tx.objectStore(TRIPS_STORE).delete(id);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch {
      memTrips.delete(id);
    }

    const activeId = await prefGet(ACTIVE_TRIP_KEY);
    if (activeId === id) {
      await prefSet(ACTIVE_TRIP_KEY, null);
    }
    const dayMap = (await prefGet(DAY_INDEX_MAP_KEY)) || {};
    if (id in dayMap) {
      delete dayMap[id];
      await prefSet(DAY_INDEX_MAP_KEY, dayMap);
    }
  }

  async function clearAll() {
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([TRIPS_STORE, PREFS_STORE], "readwrite");
        tx.objectStore(TRIPS_STORE).clear();
        tx.objectStore(PREFS_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      memTrips.clear();
      memPrefs.clear();
    }
  }

  async function getActiveTripId() {
    return prefGet(ACTIVE_TRIP_KEY);
  }

  async function setActiveTripId(id) {
    await prefSet(ACTIVE_TRIP_KEY, id || null);
  }

  async function getDayIndex(tripId) {
    if (!tripId) return 0;
    const dayMap = (await prefGet(DAY_INDEX_MAP_KEY)) || {};
    const val = Number(dayMap[tripId]);
    return Number.isFinite(val) && val >= 0 ? val : 0;
  }

  async function setDayIndex(tripId, idx) {
    if (!tripId) return;
    const dayMap = (await prefGet(DAY_INDEX_MAP_KEY)) || {};
    dayMap[tripId] = Math.max(0, Number(idx) || 0);
    await prefSet(DAY_INDEX_MAP_KEY, dayMap);
  }

  async function requestPersistence() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        return await navigator.storage.persist();
      }
    } catch {
      // ignore
    }
    return false;
  }

  global.TripStore = {
    listTrips,
    getTrip,
    saveTrip,
    deleteTrip,
    clearAll,
    getActiveTripId,
    setActiveTripId,
    getDayIndex,
    setDayIndex,
    requestPersistence
  };
})(window);
