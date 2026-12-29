#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
將行程 JSON 與離線地圖打包為旅遊 APP 可匯入的 .zip 壓縮檔。
支援一般未加密 .zip，或以 --encrypt 啟用內層 AES-256-GCM 傳輸加密。

僅使用 Python 3 標準庫（若環境已安裝 cryptography 套件則優先使用加速）。

範例:
    python3 pack_trip.py -i trip.json -o my_trip.zip
    python3 pack_trip.py -i trip.json -o my_trip_enc.zip --encrypt
"""

import argparse
import base64
import getpass
import hashlib
import hmac
import io
import json
import os
import sys
import zipfile
from typing import Dict, List, Optional, Tuple

ENC_FORMAT = "trip-app-encrypted-zip"
PBKDF2_ITERATIONS = 250000
SALT_BYTES = 16
IV_BYTES = 12
KEY_BYTES = 32
MAP_EXTENSIONS = {".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif"}

# --- Optional native accelerator ---
try:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM as _CryptoAESGCM
except ImportError:
    _CryptoAESGCM = None


# --- Pure-Python NIST FIPS 197 (AES-256) + SP 800-38D (GCM) fallback ---
_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)

_RCON = (0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40)
_XTIME = tuple(((i << 1) ^ 0x1B) & 0xFF if (i & 0x80) else (i << 1) for i in range(256))
_GCM_R = 0xE1000000000000000000000000000000


def _gf128_mul(x: int, y: int) -> int:
    z = 0
    v = y
    for i in range(127, -1, -1):
        if (x >> i) & 1:
            z ^= v
        if v & 1:
            v = (v >> 1) ^ _GCM_R
        else:
            v >>= 1
    return z


class _PureAES256GCM:
    """Zero-dependency AES-256-GCM implementation (matches Web Crypto API)."""

    def __init__(self, key: bytes) -> None:
        if len(key) != 32:
            raise ValueError("AES-256 key must be 32 bytes")
        self._rk = self._expand_key(key)
        self._h = int.from_bytes(self._encrypt_block(b"\x00" * 16), "big")

    @staticmethod
    def _expand_key(key: bytes) -> List[List[int]]:
        w = [list(key[i : i + 4]) for i in range(0, 32, 4)]
        for i in range(8, 60):
            temp = w[i - 1][:]
            if i % 8 == 0:
                temp = [_SBOX[temp[1]] ^ _RCON[i // 8], _SBOX[temp[2]], _SBOX[temp[3]], _SBOX[temp[0]]]
            elif i % 8 == 4:
                temp = [_SBOX[b] for b in temp]
            prev = w[i - 8]
            w.append([prev[j] ^ temp[j] for j in range(4)])
        round_keys = []
        for r in range(15):
            rk: List[int] = []
            for c in range(4):
                rk.extend(w[r * 4 + c])
            round_keys.append(rk)
        return round_keys

    def _encrypt_block(self, block: bytes) -> bytes:
        sbox = _SBOX
        xtime = _XTIME
        rks = self._rk
        s = list(block)
        rk0 = rks[0]
        for i in range(16):
            s[i] ^= rk0[i]

        for r in range(1, 14):
            # SubBytes + ShiftRows
            t = [
                sbox[s[0]],  sbox[s[5]],  sbox[s[10]], sbox[s[15]],
                sbox[s[4]],  sbox[s[9]],  sbox[s[14]], sbox[s[3]],
                sbox[s[8]],  sbox[s[13]], sbox[s[2]],  sbox[s[7]],
                sbox[s[12]], sbox[s[1]],  sbox[s[6]],  sbox[s[11]],
            ]
            # MixColumns + AddRoundKey
            rk = rks[r]
            for c in range(0, 16, 4):
                a0, a1, a2, a3 = t[c], t[c + 1], t[c + 2], t[c + 3]
                xr = a0 ^ a1 ^ a2 ^ a3
                s[c] = a0 ^ xr ^ xtime[a0 ^ a1] ^ rk[c]
                s[c + 1] = a1 ^ xr ^ xtime[a1 ^ a2] ^ rk[c + 1]
                s[c + 2] = a2 ^ xr ^ xtime[a2 ^ a3] ^ rk[c + 2]
                s[c + 3] = a3 ^ xr ^ xtime[a3 ^ a0] ^ rk[c + 3]

        # Final round (no MixColumns)
        rk14 = rks[14]
        out = [
            sbox[s[0]] ^ rk14[0],   sbox[s[5]] ^ rk14[1],   sbox[s[10]] ^ rk14[2],  sbox[s[15]] ^ rk14[3],
            sbox[s[4]] ^ rk14[4],   sbox[s[9]] ^ rk14[5],   sbox[s[14]] ^ rk14[6],  sbox[s[3]] ^ rk14[7],
            sbox[s[8]] ^ rk14[8],   sbox[s[13]] ^ rk14[9],  sbox[s[2]] ^ rk14[10],  sbox[s[7]] ^ rk14[11],
            sbox[s[12]] ^ rk14[12], sbox[s[1]] ^ rk14[13],  sbox[s[6]] ^ rk14[14],  sbox[s[11]] ^ rk14[15],
        ]
        return bytes(out)

    def _ghash(self, aad: bytes, ciphertext: bytes) -> bytes:
        h = self._h
        y = 0
        for data in (aad, ciphertext):
            length = len(data)
            full_end = length - (length % 16)
            for off in range(0, full_end, 16):
                y = _gf128_mul(y ^ int.from_bytes(data[off : off + 16], "big"), h)
            if full_end < length:
                rem = data[full_end:] + b"\x00" * (16 - (length - full_end))
                y = _gf128_mul(y ^ int.from_bytes(rem, "big"), h)
        len_block = ((len(aad) * 8) << 64) | (len(ciphertext) * 8)
        y = _gf128_mul(y ^ len_block, h)
        return y.to_bytes(16, "big")

    def _gctr(self, j0: bytes, data: bytes) -> bytes:
        if not data:
            return b""
        prefix = j0[:12]
        counter = int.from_bytes(j0[12:16], "big")
        out = bytearray(len(data))
        for off in range(0, len(data), 16):
            counter = (counter + 1) & 0xFFFFFFFF
            keystream = self._encrypt_block(prefix + counter.to_bytes(4, "big"))
            chunk = data[off : off + 16]
            for i, b in enumerate(chunk):
                out[off + i] = b ^ keystream[i]
        return bytes(out)

    def _j0(self, iv: bytes) -> bytes:
        if len(iv) == 12:
            return iv + b"\x00\x00\x00\x01"
        return self._ghash(b"", iv)

    def encrypt(self, iv: bytes, plaintext: bytes, aad: Optional[bytes] = None) -> bytes:
        aad_bytes = aad or b""
        j0 = self._j0(iv)
        ct = self._gctr(j0, plaintext)
        gh = self._ghash(aad_bytes, ct)
        s_mask = self._encrypt_block(j0)
        tag = bytes(a ^ b for a, b in zip(gh, s_mask))
        return ct + tag

    def decrypt(self, iv: bytes, data: bytes, aad: Optional[bytes] = None) -> bytes:
        if len(data) < 16:
            raise ValueError("Invalid ciphertext length")
        aad_bytes = aad or b""
        ct = data[:-16]
        tag = data[-16:]
        j0 = self._j0(iv)
        gh = self._ghash(aad_bytes, ct)
        s_mask = self._encrypt_block(j0)
        expected_tag = bytes(a ^ b for a, b in zip(gh, s_mask))
        if not hmac.compare_digest(tag, expected_tag):
            raise ValueError("Authentication tag verification failed")
        return self._gctr(j0, ct)


def _derive_key(password: str, salt: bytes, iterations: int = PBKDF2_ITERATIONS) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=KEY_BYTES)


def _aes_gcm_encrypt(key: bytes, iv: bytes, plaintext: bytes) -> bytes:
    if _CryptoAESGCM is not None:
        return _CryptoAESGCM(key).encrypt(iv, plaintext, None)
    return _PureAES256GCM(key).encrypt(iv, plaintext, None)


def _aes_gcm_decrypt(key: bytes, iv: bytes, ciphertext_with_tag: bytes) -> bytes:
    if _CryptoAESGCM is not None:
        return _CryptoAESGCM(key).decrypt(iv, ciphertext_with_tag, None)
    return _PureAES256GCM(key).decrypt(iv, ciphertext_with_tag, None)


def encrypt_zip_archive(inner_zip_bytes: bytes, password: str, iterations: int = PBKDF2_ITERATIONS) -> bytes:
    """Wrap inner .zip bytes inside an outer .zip containing encryption.json and payload.enc."""
    if not password:
        raise ValueError("加密密碼不可為空。")
    salt = os.urandom(SALT_BYTES)
    iv = os.urandom(IV_BYTES)
    key = _derive_key(password, salt, iterations)
    payload = _aes_gcm_encrypt(key, iv, inner_zip_bytes)
    header = {
        "format": ENC_FORMAT,
        "v": 1,
        "kdf": "PBKDF2-SHA256",
        "iterations": iterations,
        "cipher": "AES-256-GCM",
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("encryption.json", json.dumps(header, ensure_ascii=False, indent=2).encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("payload.enc", payload, compress_type=zipfile.ZIP_STORED)
    return buf.getvalue()


def decrypt_zip_archive(outer_zip_bytes: bytes, password: str) -> bytes:
    """Decrypt an outer encrypted .zip back into the inner plain .zip bytes."""
    with zipfile.ZipFile(io.BytesIO(outer_zip_bytes), "r") as zf:
        names = {n.replace("\\", "/").lstrip("./"): n for n in zf.namelist()}
        enc_key = next((k for k in names if k.lower() == "encryption.json" or k.lower().endswith("/encryption.json")), None)
        if not enc_key:
            raise ValueError("找不到 encryption.json。")
        prefix = enc_key[: -len("encryption.json")]
        pay_key = next((k for k in names if k.lower() == (prefix + "payload.enc").lower()), None)
        if not pay_key:
            raise ValueError("找不到 payload.enc。")
        header = json.loads(zf.read(names[enc_key]).decode("utf-8"))
        payload = zf.read(names[pay_key])

    if header.get("format") != ENC_FORMAT or int(header.get("v", 0)) != 1:
        raise ValueError("不支援的加密格式或版本。")

    salt = base64.b64decode(header["salt"])
    iv = base64.b64decode(header["iv"])
    iterations = int(header.get("iterations", PBKDF2_ITERATIONS))
    key = _derive_key(password, salt, iterations)
    return _aes_gcm_decrypt(key, iv, payload)


def _resolve_map_file(src: str, base_dir: str, maps_dir: Optional[str]) -> Optional[str]:
    clean = src.replace("\\", "/").lstrip("/")
    if clean.startswith("./"):
        clean = clean[2:]
    basename = os.path.basename(clean)
    candidates = [
        os.path.normpath(os.path.join(base_dir, clean)),
        os.path.normpath(os.path.join(base_dir, "maps", basename)),
    ]
    if maps_dir:
        candidates.append(os.path.normpath(os.path.join(maps_dir, basename)))
        candidates.append(os.path.normpath(os.path.join(maps_dir, clean)))

    for path in candidates:
        if os.path.isfile(path):
            return path
    return None


def _alloc_unique_name(used: set, preferred: str) -> str:
    candidate = f"maps/{preferred}"
    if candidate not in used:
        used.add(candidate)
        return candidate
    stem, ext = os.path.splitext(preferred)
    idx = 2
    while f"maps/{stem}_{idx}{ext}" in used:
        idx += 1
    candidate = f"maps/{stem}_{idx}{ext}"
    used.add(candidate)
    return candidate


def build_inner_zip(input_path: str, maps_dir: Optional[str] = None) -> Tuple[bytes, dict, int]:
    with open(input_path, "r", encoding="utf-8") as f:
        trip_obj = json.load(f)

    if not isinstance(trip_obj, dict) or not isinstance(trip_obj.get("days"), list) or len(trip_obj["days"]) == 0:
        raise ValueError("行程 JSON 必須包含非空的 days 陣列。")

    base_dir = os.path.dirname(os.path.abspath(input_path)) or os.getcwd()
    used_names: set = set()
    bundled_maps: Dict[str, bytes] = {}

    offline_maps = trip_obj.get("offlineMaps")
    if isinstance(offline_maps, list):
        for idx, item in enumerate(offline_maps):
            if not isinstance(item, dict):
                continue
            src = str(item.get("src", "")).strip()
            ext = os.path.splitext(src)[1].lower()
            resolved = _resolve_map_file(src, base_dir, maps_dir) if src and ext in MAP_EXTENSIONS else None
            if resolved:
                arc_name = _alloc_unique_name(used_names, os.path.basename(resolved))
                with open(resolved, "rb") as mf:
                    bundled_maps[arc_name] = mf.read()
                item["src"] = f"./{arc_name}"
                item.pop("svgContent", None)
            elif isinstance(item.get("svgContent"), str) and item["svgContent"].strip():
                arc_name = _alloc_unique_name(used_names, f"map_{idx + 1}.svg")
                bundled_maps[arc_name] = item["svgContent"].encode("utf-8")
                item["src"] = f"./{arc_name}"
                item.pop("svgContent", None)

    trip_json_bytes = json.dumps(trip_obj, ensure_ascii=False, indent=2).encode("utf-8")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("trip.json", trip_json_bytes)
        for arc_name, data in bundled_maps.items():
            zf.writestr(arc_name, data)

    return buf.getvalue(), trip_obj, len(bundled_maps)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="將行程 JSON 與離線地圖打包為旅遊 APP 可匯入的 .zip 檔（支援可選內層 AES-256-GCM 加密）"
    )
    parser.add_argument("-i", "--input", default="trip.json", help="行程 JSON 來源檔案路徑")
    parser.add_argument("-o", "--output", default=None, help="輸出 .zip 路徑（預設與來源檔名相同）")
    parser.add_argument("--maps-dir", default=None, help="額外搜尋離線地圖的資料夾路徑")
    parser.add_argument("-e", "--encrypt", action="store_true", help="啟用內層 AES-256-GCM 傳輸加密")
    parser.add_argument("-p", "--password", default=None, help="加密密碼（帶入此參數會自動啟用加密，建議留空改以互動輸入）")
    args = parser.parse_args()

    if not os.path.isfile(args.input):
        print(f"錯誤：找不到來源檔案 {args.input}", file=sys.stderr)
        sys.exit(1)

    output_path = args.output
    if not output_path:
        stem = os.path.splitext(os.path.basename(args.input))[0]
        output_path = f"{stem}.zip"

    inner_bytes, trip_obj, map_count = build_inner_zip(args.input, args.maps_dir)

    use_encrypt = args.encrypt or (args.password is not None) or bool(os.environ.get("TRIP_PASSWORD"))
    if use_encrypt:
        password = args.password or os.environ.get("TRIP_PASSWORD")
        if not password:
            password = getpass.getpass("請輸入 .zip 傳輸加密密碼（輸入時不會顯示）: ")
            if not password:
                print("錯誤：密碼不可為空。", file=sys.stderr)
                sys.exit(1)
            confirm = getpass.getpass("請再次確認密碼: ")
            if password != confirm:
                print("錯誤：兩次輸入的密碼不一致。", file=sys.stderr)
                sys.exit(1)
        backend = "cryptography" if _CryptoAESGCM is not None else "pure-python"
        print(f"正在進行 AES-256-GCM 加密（{backend}，PBKDF2 {PBKDF2_ITERATIONS:,} 次）...")
        final_bytes = encrypt_zip_archive(inner_bytes, password, PBKDF2_ITERATIONS)
    else:
        final_bytes = inner_bytes

    out_dir = os.path.dirname(output_path)
    if out_dir and not os.path.exists(out_dir):
        os.makedirs(out_dir)

    with open(output_path, "wb") as f:
        f.write(final_bytes)

    title = (trip_obj.get("meta") or {}).get("title") or "未命名行程"
    days_count = len(trip_obj.get("days", []))
    mode_label = "加密 .zip（內層 AES-256-GCM）" if use_encrypt else "一般 .zip（未加密）"
    print("打包完成！")
    print(f"  行程標題: {title}（{days_count} 天，離線地圖 {map_count} 張）")
    print(f"  打包模式: {mode_label}")
    print(f"  輸出檔案: {output_path} ({len(final_bytes):,} bytes)")


if __name__ == "__main__":
    main()
