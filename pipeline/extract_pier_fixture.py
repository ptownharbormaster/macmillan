#!/usr/bin/env python3
"""Extract and freeze PIER_DATA JSON fixture from index.html (or git main:index.html)."""

from __future__ import annotations

import base64
import json
import re
import struct
import subprocess
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
INDEX_PATH = ROOT_DIR / "index.html"
OUT_PATH = ROOT_DIR / "public" / "data" / "pier" / "macmillan_pier.json"

REQUIRED_KEYS = (
    "meta",
    "bathymetry",
    "ccsBathy",
    "ccsVectors",
    "westFloats",
    "controlPoints",
    "bents",
    "tBents",
    "inspections",
)


def _read_source_html() -> tuple[str, str]:
    if INDEX_PATH.exists():
        text = INDEX_PATH.read_text(encoding="utf-8")
        if "const PIER_DATA =" in text and "__PIER_DATA_JSON__" not in text:
            return text, str(INDEX_PATH)

    # Fallback to git main:index.html if index.html has already been replaced by Vite entry
    out = subprocess.check_output(
        ["git", "show", "main:index.html"],
        cwd=str(ROOT_DIR),
        text=True,
        encoding="utf-8",
    )
    return out, "git show main:index.html"


def extract_pier_data(html_text: str) -> dict:
    match = re.search(r"const PIER_DATA\s*=\s*(\{.*?\});(?=\s*(?:\r?\n|$))", html_text, re.MULTILINE)
    if match:
        return json.loads(match.group(1))

    # Fallback multiline decoder in case formatting differs
    prefix = re.search(r"const PIER_DATA\s*=\s*", html_text)
    if not prefix:
        raise RuntimeError("Could not locate `const PIER_DATA = ...` in source HTML")
    data, _ = json.JSONDecoder().raw_decode(html_text, prefix.end())
    return data


def verify_fixture(data: dict) -> None:
    missing = [k for k in REQUIRED_KEYS if k not in data]
    if missing:
        raise ValueError(f"Missing required keys in PIER_DATA: {missing}")

    n_bents = len(data["bents"])
    n_tbents = len(data["tBents"])
    n_west = len(data["westFloats"])
    ccs = data["ccsBathy"]
    raw_bytes = base64.b64decode(ccs["b64"])
    arr = struct.unpack(f"<{ccs['nx'] * ccs['nz']}h", raw_bytes)
    valid_cells = sum(1 for v in arr if v != ccs["nodata"])

    assert n_bents == 54, f"Expected 54 bents, got {n_bents}"
    assert n_tbents == 16, f"Expected 16 tBents, got {n_tbents}"
    assert n_west == 10, f"Expected 10 westFloats, got {n_west}"
    assert ccs["validCells"] == 40385, f"Expected validCells == 40385, got {ccs['validCells']}"
    assert valid_cells == 40385, f"Expected decoded valid CCS cells == 40385, got {valid_cells}"

    print(
        f"Verified fixture: keys={list(data.keys())}, "
        f"bents={n_bents}, tBents={n_tbents}, westFloats={n_west}, "
        f"validCcsCells={valid_cells}"
    )


def main() -> None:
    html_text, source_desc = _read_source_html()
    data = extract_pier_data(html_text)
    verify_fixture(data)

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    print(f"Extracted PIER_DATA from {source_desc} -> {OUT_PATH} ({OUT_PATH.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
