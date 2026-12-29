/**
 * js/zip.js
 * 零外部依賴、全離線瀏覽器端 .zip 解壓縮與打包工具
 * 支援 STORE (0) 與 DEFLATE (8, 原生 DecompressionStream / CompressionStream)
 */
(function (global) {
  "use strict";

  const TEXT_DECODER = new TextDecoder("utf-8");
  const TEXT_ENCODER = new TextEncoder();
  const ENC_FORMAT = "trip-app-encrypted-zip";
  const ENC_DEFAULT_ITERATIONS = 250000;

  function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const bin = atob(String(b64 || "").trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function isCryptoAvailable() {
    return Boolean(global && global.crypto && global.crypto.subtle);
  }

  async function deriveAesGcmKey(password, saltBytes, iterations, usages) {
    if (!isCryptoAvailable()) {
      throw new Error("此瀏覽器環境不支援 Web Crypto 加密功能（需使用 HTTPS 或 localhost）。");
    }
    const keyMaterial = await global.crypto.subtle.importKey(
      "raw",
      TEXT_ENCODER.encode(String(password ?? "")),
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );
    return global.crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: saltBytes,
        iterations,
        hash: "SHA-256"
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      usages
    );
  }

  // CRC-32 (IEEE 802.3) lookup table
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function normalizePath(rawPath) {
    return String(rawPath || "")
      .replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/^\/+/, "")
      .replace(/\/{2,}/g, "/");
  }

  function shouldSkipEntry(normName) {
    if (!normName || normName.endsWith("/")) return true;
    const parts = normName.split("/");
    if (parts.some(p => p === "__MACOSX")) return true;
    const base = parts[parts.length - 1];
    if (!base || base === ".DS_Store" || base.startsWith("._") || base === "Thumbs.db") {
      return true;
    }
    return false;
  }

  function guessMimeType(filename) {
    const lower = String(filename || "").toLowerCase();
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    if (lower.endsWith(".json")) return "application/json";
    if (lower.endsWith(".txt")) return "text/plain;charset=utf-8";
    return "application/octet-stream";
  }

  function concatUint8(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function readStreamBytes(stream) {
    const reader = stream.getReader();
    const chunks = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return concatUint8(chunks);
  }

  async function inflateRaw(compressedBytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("此瀏覽器版本不支援離線解壓縮（需 iOS 16.4+ 或現代瀏覽器）。");
    }
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(compressedBytes).catch(() => {});
    writer.close().catch(() => {});
    return readStreamBytes(ds.readable);
  }

  async function deflateRaw(rawBytes) {
    if (typeof CompressionStream === "undefined") {
      return null;
    }
    try {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      writer.write(rawBytes).catch(() => {});
      writer.close().catch(() => {});
      return await readStreamBytes(cs.readable);
    } catch {
      return null;
    }
  }

  function findEocdOffset(bytes, view) {
    const minOffset = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minOffset; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        return i;
      }
    }
    return -1;
  }

  async function unzip(input) {
    const bytes = input instanceof Uint8Array
      ? input
      : new Uint8Array(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (bytes.length < 22) {
      throw new Error("不是有效的 .zip 壓縮檔。");
    }

    const eocdOffset = findEocdOffset(bytes, view);
    if (eocdOffset === -1) {
      throw new Error("不是有效的 .zip 壓縮檔（找不到中央目錄結尾）。");
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    if (cdOffset + cdSize > bytes.length) {
      throw new Error("壓縮檔內容不完整或已損毀。");
    }

    const files = new Map();
    let ptr = cdOffset;

    for (let i = 0; i < totalEntries; i++) {
      if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) {
        throw new Error("壓縮檔中央目錄格式錯誤。");
      }

      const flags = view.getUint16(ptr + 8, true);
      const method = view.getUint16(ptr + 10, true);
      const compressedSize = view.getUint32(ptr + 20, true);
      const uncompressedSize = view.getUint32(ptr + 24, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localHeaderOffset = view.getUint32(ptr + 42, true);

      const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
      const rawName = TEXT_DECODER.decode(nameBytes);
      ptr += 46 + nameLen + extraLen + commentLen;

      if ((flags & 0x0001) !== 0) {
        throw new Error("不支援設密碼加密的 .zip 檔，請改用未加密的標準 .zip 壓縮檔。");
      }

      const normName = normalizePath(rawName);
      if (shouldSkipEntry(normName)) {
        continue;
      }

      if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
        throw new Error(`壓縮檔內項目格式錯誤：${normName}`);
      }

      const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + compressedSize;

      if (dataEnd > bytes.length) {
        throw new Error(`壓縮檔項目超出邊界：${normName}`);
      }

      const compressedSlice = bytes.subarray(dataStart, dataEnd);
      let outBytes;

      if (method === 0) {
        outBytes = new Uint8Array(compressedSlice);
      } else if (method === 8) {
        outBytes = await inflateRaw(compressedSlice);
      } else {
        throw new Error(`不支援的壓縮演算法 (method ${method})：${normName}`);
      }

      if (uncompressedSize > 0 && outBytes.length !== uncompressedSize) {
        // 僅在明顯不符時提醒（保留正常資料）
        if (Math.abs(outBytes.length - uncompressedSize) > 0) {
          throw new Error(`壓縮檔項目大小校驗失敗：${normName}`);
        }
      }

      files.set(normName, outBytes);
    }

    return { files };
  }

  function getDosDateTime(date = new Date()) {
    const year = Math.max(1980, date.getFullYear());
    const dosTime =
      ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      ((Math.floor(date.getSeconds() / 2)) & 0x1f);
    const dosDate =
      (((year - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f);
    return { dosTime, dosDate };
  }

  async function createZip(entries) {
    const { dosTime, dosDate } = getDosDateTime(new Date());
    const localParts = [];
    const cdParts = [];
    let offset = 0;

    for (const entry of entries) {
      const name = normalizePath(entry.name);
      if (!name) continue;
      const nameBytes = TEXT_ENCODER.encode(name);
      const rawBytes = typeof entry.data === "string"
        ? TEXT_ENCODER.encode(entry.data)
        : (entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data));

      const crc = crc32(rawBytes);
      let method = 0;
      let payload = rawBytes;

      if (rawBytes.length >= 32) {
        const deflated = await deflateRaw(rawBytes);
        if (deflated && deflated.length < rawBytes.length) {
          method = 8;
          payload = deflated;
        }
      }

      const lfh = new Uint8Array(30 + nameBytes.length);
      const lfhView = new DataView(lfh.buffer);
      lfhView.setUint32(0, 0x04034b50, true);
      lfhView.setUint16(4, 20, true);        // version needed
      lfhView.setUint16(6, 0x0800, true);    // UTF-8 filename flag
      lfhView.setUint16(8, method, true);
      lfhView.setUint16(10, dosTime, true);
      lfhView.setUint16(12, dosDate, true);
      lfhView.setUint32(14, crc, true);
      lfhView.setUint32(18, payload.length, true);
      lfhView.setUint32(22, rawBytes.length, true);
      lfhView.setUint16(26, nameBytes.length, true);
      lfhView.setUint16(28, 0, true);
      lfh.set(nameBytes, 30);

      localParts.push(lfh, payload);

      const cdh = new Uint8Array(46 + nameBytes.length);
      const cdhView = new DataView(cdh.buffer);
      cdhView.setUint32(0, 0x02014b50, true);
      cdhView.setUint16(4, 20, true);        // version made by
      cdhView.setUint16(6, 20, true);        // version needed
      cdhView.setUint16(8, 0x0800, true);    // UTF-8 filename flag
      cdhView.setUint16(10, method, true);
      cdhView.setUint16(12, dosTime, true);
      cdhView.setUint16(14, dosDate, true);
      cdhView.setUint32(16, crc, true);
      cdhView.setUint32(20, payload.length, true);
      cdhView.setUint32(24, rawBytes.length, true);
      cdhView.setUint16(28, nameBytes.length, true);
      cdhView.setUint16(30, 0, true);        // extra length
      cdhView.setUint16(32, 0, true);        // comment length
      cdhView.setUint16(34, 0, true);        // disk number
      cdhView.setUint16(36, 0, true);        // internal attrs
      cdhView.setUint32(38, 0, true);        // external attrs
      cdhView.setUint32(42, offset, true);   // local header offset
      cdh.set(nameBytes, 46);

      cdParts.push(cdh);
      offset += lfh.length + payload.length;
    }

    const cdSize = cdParts.reduce((sum, p) => sum + p.byteLength, 0);
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);
    eocdView.setUint16(4, 0, true);
    eocdView.setUint16(6, 0, true);
    eocdView.setUint16(8, cdParts.length, true);
    eocdView.setUint16(10, cdParts.length, true);
    eocdView.setUint32(12, cdSize, true);
    eocdView.setUint32(16, offset, true);
    eocdView.setUint16(20, 0, true);

    return concatUint8([...localParts, ...cdParts, eocd]);
  }

  async function createZipBlob(entries) {
    const bytes = await createZip(entries);
    return new Blob([bytes], { type: "application/zip" });
  }

  function findEncryptedBundle(files) {
    if (!(files instanceof Map)) return null;
    for (const key of files.keys()) {
      const lower = key.toLowerCase();
      if (lower === "encryption.json" || lower.endsWith("/encryption.json")) {
        const prefix = key.slice(0, key.length - "encryption.json".length);
        let payloadKey = null;
        for (const candidate of files.keys()) {
          if (candidate.toLowerCase() === (prefix + "payload.enc").toLowerCase()) {
            payloadKey = candidate;
            break;
          }
        }
        if (payloadKey) {
          return {
            headerBytes: files.get(key),
            payloadBytes: files.get(payloadKey),
            prefix
          };
        }
      }
    }
    return null;
  }

  async function encryptZipBytes(innerZipBytes, password, iterations = ENC_DEFAULT_ITERATIONS) {
    if (!password) {
      throw new Error("加密密碼不可為空。");
    }
    const plainBytes = innerZipBytes instanceof Uint8Array
      ? innerZipBytes
      : new Uint8Array(innerZipBytes);
    const salt = global.crypto.getRandomValues(new Uint8Array(16));
    const iv = global.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesGcmKey(password, salt, iterations, ["encrypt"]);
    const cipherBuf = await global.crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      plainBytes
    );
    const header = {
      format: ENC_FORMAT,
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations,
      cipher: "AES-256-GCM",
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv)
    };
    return createZip([
      { name: "encryption.json", data: JSON.stringify(header, null, 2) },
      { name: "payload.enc", data: new Uint8Array(cipherBuf) }
    ]);
  }

  async function decryptZipBundle(bundle, password) {
    if (!bundle || !bundle.headerBytes || !bundle.payloadBytes) {
      throw new Error("加密檔結構不完整，無法解密。");
    }
    let header;
    try {
      header = JSON.parse(TEXT_DECODER.decode(bundle.headerBytes));
    } catch {
      throw new Error("encryption.json 格式錯誤，無法讀取加密資訊。");
    }
    if (
      !header ||
      header.format !== ENC_FORMAT ||
      Number(header.v) !== 1 ||
      !header.salt ||
      !header.iv
    ) {
      throw new Error("不支援的加密格式或版本。");
    }
    const iterations = Number(header.iterations) || ENC_DEFAULT_ITERATIONS;
    const salt = base64ToBytes(header.salt);
    const iv = base64ToBytes(header.iv);
    const key = await deriveAesGcmKey(password, salt, iterations, ["decrypt"]);
    try {
      const plainBuf = await global.crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        key,
        bundle.payloadBytes
      );
      return new Uint8Array(plainBuf);
    } catch {
      throw new Error("密碼錯誤或加密檔已毀損，無法解密。");
    }
  }

  async function createEncryptedZipBlob(entries, password, iterations = ENC_DEFAULT_ITERATIONS) {
    const innerBytes = await createZip(entries);
    const outerBytes = await encryptZipBytes(innerBytes, password, iterations);
    return new Blob([outerBytes], { type: "application/zip" });
  }

  const api = {
    crc32,
    normalizePath,
    guessMimeType,
    isCryptoAvailable,
    unzip,
    createZip,
    createZipBlob,
    findEncryptedBundle,
    encryptZipBytes,
    decryptZipBundle,
    createEncryptedZipBlob
  };

  if (typeof global !== "undefined") {
    global.TripZip = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
