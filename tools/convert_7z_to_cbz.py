#!/usr/bin/env python3
"""
Lossless Batch Converter: .7z / .cb7 / .rar / .cbr -> .cbz (ZIP STORE mode)
- Zero image recompression (100% original quality, fastest iPhone Safari import)
- Automatically uses 7-Zip (7z.exe) if installed, or falls back to Windows built-in tar.exe (bsdtar)
- Preserves original archives untouched; writes .cbz files into a 'CBZ_輸出' folder (or --out dir)

Usage:
  python convert_7z_to_cbz.py <file_or_folder> [more_files_or_folders...]
  python convert_7z_to_cbz.py <folder> --recursive
"""

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

SUPPORTED_ARCHIVES = {".7z", ".cb7", ".rar", ".cbr"}
SUPPORTED_IMAGES = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
IGNORED_NAMES = {"__macosx", "thumbs.db", "desktop.ini"}


def natural_key(path_str: str):
    parts = path_str.replace("\\", "/").split("/")
    key = []
    for seg in parts:
        tokens = re.split(r"(\d+)", seg)
        seg_key = []
        for tok in tokens:
            if tok.isdigit():
                seg_key.append((0, int(tok), len(tok), tok))
            else:
                seg_key.append((1, tok.lower(), len(tok), tok))
        key.append(seg_key)
    return key


def is_valid_image(rel_path: Path) -> bool:
    for part in rel_path.parts:
        low = part.lower()
        if low in IGNORED_NAMES or part.startswith("."):
            return False
    return rel_path.suffix.lower() in SUPPORTED_IMAGES


def find_extractor():
    # 1. Prefer 7-Zip CLI (handles 7z, RAR4, RAR5, etc.)
    candidates = [
        shutil.which("7z"),
        r"C:\Program Files\7-Zip\7z.exe",
        r"C:\Program Files (x86)\7-Zip\7z.exe",
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return ("7z", path)

    # 2. Fallback to Windows 10/11 built-in bsdtar (libarchive)
    tar_path = shutil.which("tar")
    if tar_path:
        return ("tar", tar_path)

    return (None, None)


def extract_archive(archive_path: Path, dest_dir: Path, tool_kind: str, tool_path: str):
    if tool_kind == "7z":
        cmd = [tool_path, "x", "-y", f"-o{dest_dir}", str(archive_path)]
    elif tool_kind == "tar":
        cmd = [tool_path, "-xf", str(archive_path), "-C", str(dest_dir)]
    else:
        raise RuntimeError("找不到 7-Zip (7z.exe) 或系統 tar.exe，請先安裝 7-Zip。")

    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(f"解壓失敗（代碼 {proc.returncode}）：{err_msg[:300]}")


def convert_single(archive_path: Path, out_dir: Path, tool_kind: str, tool_path: str, overwrite: bool = False):
    out_dir.mkdir(parents=True, exist_ok=True)
    target_cbz = out_dir / f"{archive_path.stem}.cbz"

    if target_cbz.exists() and not overwrite:
        print(f"  [略過] 已存在：{target_cbz.name}")
        return "skipped"

    with tempfile.TemporaryDirectory(prefix="cbz_conv_") as tmp:
        tmp_path = Path(tmp)
        extract_archive(archive_path, tmp_path, tool_kind, tool_path)

        images = []
        for root, _, files in os.walk(tmp_path):
            for fname in files:
                full = Path(root) / fname
                rel = full.relative_to(tmp_path)
                if is_valid_image(rel):
                    images.append((rel.as_posix(), full))

        if not images:
            print(f"  [警告] 壓縮檔內找不到支援的圖片：{archive_path.name}")
            return "empty"

        images.sort(key=lambda item: natural_key(item[0]))

        # ZIP_STORED: lossless & instant unzip on iPhone Safari (images are already compressed!)
        tmp_cbz = target_cbz.with_suffix(".cbz.tmp")
        try:
            with zipfile.ZipFile(tmp_cbz, "w", compression=zipfile.ZIP_STORED) as zf:
                for arcname, full_path in images:
                    zf.write(full_path, arcname=arcname)
            os.replace(tmp_cbz, target_cbz)
        finally:
            if tmp_cbz.exists():
                tmp_cbz.unlink(missing_ok=True)

        size_mb = target_cbz.stat().st_size / (1024 * 1024)
        print(f"  [完成] {archive_path.name} -> {target_cbz.name}（{len(images)} 頁, {size_mb:.1f} MB）")
        return "ok"


def collect_targets(inputs, recursive: bool):
    tasks = []
    for raw in inputs:
        p = Path(raw.strip().strip('"'))
        if not p.exists():
            print(f"[略過] 找不到路徑：{p}")
            continue
        if p.is_file():
            if p.suffix.lower() in SUPPORTED_ARCHIVES:
                tasks.append((p, p.parent / "CBZ_輸出"))
            else:
                print(f"[略過] 不支援的副檔名：{p.name}")
        elif p.is_dir():
            pattern = "**/*" if recursive else "*"
            for child in sorted(p.glob(pattern)):
                if child.is_file() and child.suffix.lower() in SUPPORTED_ARCHIVES:
                    rel_parent = child.parent.relative_to(p)
                    out_sub = p / "CBZ_輸出" / rel_parent
                    tasks.append((child, out_sub))
    return tasks


def main():
    parser = argparse.ArgumentParser(description="批次無損將 7z/cb7/rar/cbr 轉換為 iPhone Safari 最佳化的 .cbz")
    parser.add_argument("inputs", nargs="*", help="要轉換的檔案或資料夾路徑")
    parser.add_argument("-r", "--recursive", action="store_true", help="包含子資料夾內的壓縮檔")
    parser.add_argument("-f", "--overwrite", action="store_true", help="若目標 .cbz 已存在則覆蓋")
    args = parser.parse_args()

    tool_kind, tool_path = find_extractor()
    if not tool_kind:
        print("錯誤：本機找不到 7-Zip (7z.exe) 或 tar.exe，請先安裝 7-Zip 後再執行。")
        sys.exit(1)

    print(f"使用解壓引擎：{tool_kind} ({tool_path})")

    inputs = args.inputs
    if not inputs:
        print("\n請輸入包含 .7z 漫畫的資料夾路徑（或直接將資料夾拖曳進此視窗後按 Enter）：")
        user_in = input("> ").strip()
        if not user_in:
            print("未輸入路徑，結束程式。")
            return
        inputs = [user_in]

    tasks = collect_targets(inputs, recursive=args.recursive)
    if not tasks:
        print("找不到任何 .7z / .cb7 / .rar / .cbr 檔案。")
        return

    print(f"\n共找到 {len(tasks)} 個壓縮檔，開始無損轉為 .cbz（不會修改原始檔）…\n")

    ok_count = 0
    skip_count = 0
    fail_count = 0

    for idx, (src, out_dir) in enumerate(tasks, start=1):
        print(f"[{idx}/{len(tasks)}] 處理：{src.name}")
        try:
            res = convert_single(src, out_dir, tool_kind, tool_path, overwrite=args.overwrite)
            if res == "ok":
                ok_count += 1
            elif res == "skipped":
                skip_count += 1
            else:
                fail_count += 1
        except Exception as exc:
            fail_count += 1
            print(f"  [失敗] {src.name}：{exc}")

    print(f"\n轉換完成！成功：{ok_count}、略過：{skip_count}、失敗：{fail_count}")
    print("轉好的 .cbz 已存放於原資料夾內的「CBZ_輸出」資料夾中。")


if __name__ == "__main__":
    main()
