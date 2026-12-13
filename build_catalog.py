#!/usr/bin/env python3
"""Scan songs/* folders and regenerate catalog.json for Thapster 2.1 OnlineSongCatalog."""
import hashlib
import json
import os
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
SONGS_DIR = os.path.join(ROOT, "songs")
CATALOG_PATH = os.path.join(ROOT, "catalog.json")

# Songs currently open to play; all other folders in songs/ are shown as "COMING SOON"
PLAYABLE_SLUGS = {
    "saengsutthai",
    "ther",
    "rualek",
    "khanoisomkhuantai",
    "kloem",
    "cheewitpenkhongrao",
    "cheewityangkhongsuayngam",
    "yoothorloeidaimai",
    "chanchao",
    "khucheewit",
}


def build_catalog():
    songs = []
    if os.path.isdir(SONGS_DIR):
        for slug in sorted(os.listdir(SONGS_DIR)):
            folder = os.path.join(SONGS_DIR, slug)
            if not os.path.isdir(folder):
                continue

            meta = {}
            meta_path = os.path.join(folder, "meta.json")
            if os.path.isfile(meta_path):
                try:
                    with open(meta_path, "r", encoding="utf-8-sig") as f:
                        meta = json.load(f)
                except Exception:
                    meta = {}

            title = str(meta.get("title") or slug).strip()
            artist = str(meta.get("artist") or "Custom Artist").strip()
            bpm = int(meta.get("bpm") or 120)
            length = int(meta.get("length") or 180)
            song_id = str(meta.get("id") or title or slug).strip()

            files = []
            icon_url = ""
            for fname in sorted(os.listdir(folder)):
                fpath = os.path.join(folder, fname)
                if not os.path.isfile(fpath) or fname.startswith("."):
                    continue
                rel_url = f"songs/{slug}/{fname}"
                h = hashlib.sha256()
                with open(fpath, "rb") as hf:
                    for chunk in iter(lambda: hf.read(65536), b""):
                        h.update(chunk)
                files.append({
                    "name": fname,
                    "url": rel_url,
                    "size": os.path.getsize(fpath),
                    "sha256": h.hexdigest()[:16],
                })
                low = fname.lower()
                if not icon_url and low in ("icon.png", "icon.jpg", "graphic.jpg", "graphic.png", "bg.jpg"):
                    icon_url = rel_url

            if not any(x["name"].lower().endswith(".bin") for x in files):
                continue

            coming_soon = slug not in PLAYABLE_SLUGS

            songs.append({
                "id": song_id,
                "slug": slug,
                "title": title,
                "artist": artist,
                "bpm": bpm,
                "length": length,
                "icon": icon_url,
                "comingSoon": coming_soon,
                "files": [] if coming_soon else files,
            })

    payload = {
        "version": int(time.time()),
        "songs": songs,
    }
    with open(CATALOG_PATH, "w", encoding="utf-8", newline="\n") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(f"Updated catalog.json with {len(songs)} song(s).")


if __name__ == "__main__":
    build_catalog()
