#!/usr/bin/env python3
"""Sync `photos/` into `data/photos.json`, sorted newest-first with place names.

Reads EXIF capture timestamps (`DateTimeOriginal`) and GPS coordinates directly
from the first 64 KB of each JPEG using only the Python standard library, then
reverse-geocodes new GPS locations via OpenStreetMap Nominatim.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT_DIR = Path(__file__).resolve().parent.parent
PHOTOS_DIR = ROOT_DIR / "photos"
DATA_PATH = ROOT_DIR / "data" / "photos.json"

IMAGE_EXTENSIONS = {".jpg", ".jpeg"}
EXIF_READ_BYTES = 65_536
NOMINATIM_URL = "https://nominatim.openstreetmap.org/reverse"
NOMINATIM_DELAY_SEC = 1.1
USER_AGENT = "shashin-portfolio/1.0 (https://github.com/local/shashin)"

TIFF_TYPE_SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8}
PRIMARY_ADDRESS_KEYS = (
    "tourism",
    "leisure",
    "park",
    "amenity",
    "historic",
    "building",
    "university",
    "college",
    "road",
    "pedestrian",
    "footway",
    "neighbourhood",
    "suburb",
    "quarter",
    "village",
    "town",
)
LOCALITY_ADDRESS_KEYS = ("city", "town", "village", "county", "state")


def _read_u16(buf: bytes, offset: int, little_endian: bool) -> int:
    fmt = "<H" if little_endian else ">H"
    return struct.unpack_from(fmt, buf, offset)[0]


def _read_u32(buf: bytes, offset: int, little_endian: bool) -> int:
    fmt = "<I" if little_endian else ">I"
    return struct.unpack_from(fmt, buf, offset)[0]


def _read_rationals(buf: bytes, offset: int, count: int, little_endian: bool) -> list[float] | None:
    values: list[float] = []
    for index in range(count):
        pos = offset + index * 8
        if pos + 8 > len(buf):
            return None
        numerator = _read_u32(buf, pos, little_endian)
        denominator = _read_u32(buf, pos + 4, little_endian)
        if denominator == 0:
            return None
        values.append(numerator / denominator)
    return values


def _read_ifd_entries(buf: bytes, tiff_start: int, ifd_offset: int, little_endian: bool) -> dict[int, object]:
    abs_offset = tiff_start + ifd_offset
    if ifd_offset < 0 or abs_offset + 2 > len(buf):
        return {}

    entries: dict[int, object] = {}
    count = _read_u16(buf, abs_offset, little_endian)
    for i in range(count):
        entry_offset = abs_offset + 2 + i * 12
        if entry_offset + 12 > len(buf):
            break

        tag = _read_u16(buf, entry_offset, little_endian)
        tag_type = _read_u16(buf, entry_offset + 2, little_endian)
        val_count = _read_u32(buf, entry_offset + 4, little_endian)
        unit_size = TIFF_TYPE_SIZES.get(tag_type)
        if not unit_size or val_count <= 0:
            continue

        byte_len = unit_size * val_count
        value_offset = (
            entry_offset + 8
            if byte_len <= 4
            else tiff_start + _read_u32(buf, entry_offset + 8, little_endian)
        )
        if value_offset < tiff_start or value_offset + byte_len > len(buf):
            continue

        if tag_type == 2:  # ASCII
            raw = buf[value_offset : value_offset + val_count]
            entries[tag] = raw.rstrip(b"\x00").decode("utf-8", errors="replace").strip()
        elif tag_type == 3 and val_count == 1:  # SHORT
            entries[tag] = _read_u16(buf, value_offset, little_endian)
        elif tag_type == 4 and val_count == 1:  # LONG
            entries[tag] = _read_u32(buf, value_offset, little_endian)
        elif tag_type == 5:  # RATIONAL
            entries[tag] = _read_rationals(buf, value_offset, val_count, little_endian)

    return entries


def extract_exif_time_and_gps(photo_path: Path) -> tuple[str, tuple[float, float] | None]:
    """Return `(iso_datetime, (lat, lon) | None)` from a JPEG's EXIF header."""
    with photo_path.open("rb") as fh:
        buf = fh.read(EXIF_READ_BYTES)

    fallback_dt = datetime.fromtimestamp(photo_path.stat().st_mtime).strftime("%Y-%m-%dT%H:%M:%S")
    if len(buf) < 12 or buf[:2] != b"\xff\xd8":
        return fallback_dt, None

    offset = 2
    while offset + 4 <= len(buf) and buf[offset] == 0xFF:
        marker = buf[offset + 1]
        if marker in (0xDA, 0xD9):  # SOS or EOI
            break
        if marker == 0x01 or 0xD0 <= marker <= 0xD7:
            offset += 2
            continue

        seg_len = struct.unpack_from(">H", buf, offset + 2)[0]
        if seg_len < 2:
            break

        if marker == 0xE1 and offset + 10 <= len(buf) and buf[offset + 4 : offset + 10] == b"Exif\x00\x00":
            tiff_start = offset + 10
            if tiff_start + 8 > len(buf):
                break
            endian_bytes = buf[tiff_start : tiff_start + 2]
            if endian_bytes not in (b"II", b"MM"):
                break
            little_endian = endian_bytes == b"II"
            if _read_u16(buf, tiff_start + 2, little_endian) != 42:
                break

            ifd0_offset = _read_u32(buf, tiff_start + 4, little_endian)
            ifd0 = _read_ifd_entries(buf, tiff_start, ifd0_offset, little_endian)

            captured_iso = fallback_dt
            exif_ptr = ifd0.get(0x8769)
            if isinstance(exif_ptr, int):
                sub_ifd = _read_ifd_entries(buf, tiff_start, exif_ptr, little_endian)
                raw_dt = sub_ifd.get(0x9003)
                if isinstance(raw_dt, str):
                    match = re.match(r"^(\d{4}):(\d{2}):(\d{2})(?:\s+(\d{2}):(\d{2}):(\d{2}))?", raw_dt)
                    if match:
                        date_part = f"{match[1]}-{match[2]}-{match[3]}"
                        captured_iso = f"{date_part}T{match[4]}:{match[5]}:{match[6]}" if match[4] else date_part

            gps_coords: tuple[float, float] | None = None
            gps_ptr = ifd0.get(0x8825)
            if isinstance(gps_ptr, int):
                gps_ifd = _read_ifd_entries(buf, tiff_start, gps_ptr, little_endian)
                lat_ref = str(gps_ifd.get(0x0001) or "").upper()
                lon_ref = str(gps_ifd.get(0x0003) or "").upper()
                lat_dms = gps_ifd.get(0x0002)
                lon_dms = gps_ifd.get(0x0004)
                if (
                    lat_ref in ("N", "S")
                    and lon_ref in ("E", "W")
                    and isinstance(lat_dms, list)
                    and isinstance(lon_dms, list)
                    and len(lat_dms) == 3
                    and len(lon_dms) == 3
                ):
                    lat = lat_dms[0] + lat_dms[1] / 60.0 + lat_dms[2] / 3600.0
                    lon = lon_dms[0] + lon_dms[1] / 60.0 + lon_dms[2] / 3600.0
                    if lat_ref == "S":
                        lat = -lat
                    if lon_ref == "W":
                        lon = -lon
                    gps_coords = (round(lat, 6), round(lon, 6))

            return captured_iso, gps_coords

        offset += 2 + seg_len

    return fallback_dt, None


def format_place_name(payload: dict) -> str | None:
    """Turn a Nominatim reverse-geocode payload into a concise place label."""
    address = payload.get("address") or {}
    primary = ""

    candidate_name = str(payload.get("name") or "").strip()
    if candidate_name and not candidate_name.isdigit():
        primary = candidate_name
    else:
        for key in PRIMARY_ADDRESS_KEYS:
            value = str(address.get(key) or "").strip()
            if value:
                primary = value
                break

    locality = ""
    for key in LOCALITY_ADDRESS_KEYS:
        value = str(address.get(key) or "").strip()
        if value:
            locality = value
            break

    if primary and locality:
        if primary.casefold() == locality.casefold() or locality.casefold() in primary.casefold():
            return primary
        return f"{primary}, {locality}"
    if primary:
        return primary
    if locality:
        country = str(address.get("country") or "").strip()
        return f"{locality}, {country}" if country else locality

    display = str(payload.get("display_name") or "").strip()
    if display:
        parts = [part.strip() for part in display.split(",") if part.strip() and not part.strip().isdigit()]
        if parts:
            return ", ".join(parts[:2])
    return None


def reverse_geocode(lat: float, lon: float) -> str | None:
    query = urllib.parse.urlencode(
        {
            "format": "jsonv2",
            "lat": f"{lat:.6f}",
            "lon": f"{lon:.6f}",
            "zoom": "17",
            "accept-language": "en",
        }
    )
    req = urllib.request.Request(f"{NOMINATIM_URL}?{query}", headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return format_place_name(payload)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as err:
        print(f"  warning: reverse-geocode failed for ({lat:.4f}, {lon:.4f}): {err}")
        return None


def order_entry_keys(entry: dict) -> dict:
    preferred_order = ("file", "title", "location", "desc", "tags", "star", "alt")
    ordered: dict[str, object] = {}
    for key in preferred_order:
        if key in entry:
            ordered[key] = entry[key]
    for key, value in entry.items():
        if key not in ordered:
            ordered[key] = value
    return ordered


def sync_photos(*, geocode: bool, refresh_locations: bool) -> None:
    disk_files = sorted(
        p.name for p in PHOTOS_DIR.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS
    )
    disk_set = set(disk_files)

    existing_by_file: dict[str, dict] = {}
    if DATA_PATH.exists():
        raw_entries = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        for raw in raw_entries:
            obj = {"file": raw} if isinstance(raw, str) else dict(raw)
            filename = str(obj.get("file") or "").removeprefix("photos/")
            if filename:
                obj["file"] = filename
                existing_by_file[filename] = obj

    added = [name for name in disk_files if name not in existing_by_file]
    removed = [name for name in existing_by_file if name not in disk_set]

    geocode_cache: dict[tuple[float, float], str | None] = {}
    last_request_time = 0.0
    geocoded_count = 0

    records: list[tuple[str, str, dict]] = []
    for filename in disk_files:
        photo_path = PHOTOS_DIR / filename
        captured_iso, gps = extract_exif_time_and_gps(photo_path)
        entry = dict(existing_by_file.get(filename, {"file": filename}))

        needs_location = refresh_locations or not str(entry.get("location") or "").strip()
        if geocode and gps is not None and needs_location:
            cluster_key = (round(gps[0], 3), round(gps[1], 3))
            if cluster_key not in geocode_cache:
                elapsed = time.monotonic() - last_request_time
                if last_request_time > 0 and elapsed < NOMINATIM_DELAY_SEC:
                    time.sleep(NOMINATIM_DELAY_SEC - elapsed)
                geocode_cache[cluster_key] = reverse_geocode(gps[0], gps[1])
                last_request_time = time.monotonic()

            place_name = geocode_cache[cluster_key]
            if place_name:
                entry["location"] = place_name
                geocoded_count += 1

        records.append((captured_iso, photo_path.stem.lower(), order_entry_keys(entry)))

    # Sort newest-first by EXIF capture timestamp, breaking ties by stem descending
    records.sort(key=lambda item: (item[0], item[1]), reverse=True)
    output = [record[2] for record in records]

    DATA_PATH.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(
        f"Synced {len(output)} photos -> {DATA_PATH.relative_to(ROOT_DIR)} "
        f"(added: {len(added)}, removed: {len(removed)}, geocoded: {geocoded_count})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync photos/ into data/photos.json with EXIF ordering and locations.")
    parser.add_argument("--no-geocode", action="store_true", help="Skip reverse-geocoding GPS coordinates.")
    parser.add_argument(
        "--refresh-locations",
        action="store_true",
        help="Re-query reverse-geocoding even for photos that already have a location.",
    )
    args = parser.parse_args()
    sync_photos(geocode=not args.no_geocode, refresh_locations=args.refresh_locations)


if __name__ == "__main__":
    main()
