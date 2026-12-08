#!/usr/bin/env python3
"""
MacMillan Pier Digital Twin — Pure Python 3.12 Stdlib QR Sticker Sheet Generator (Phase 4E)

Generates print-ready A4/Letter HTML sticker sheets containing crisp vector <svg>
ISO/IEC 18004 Byte-mode QR codes (Error Correction Level M, Versions 1..10)
linking directly to `${base_url}?asset=${asset_id}` for every infrastructure asset
in `public/data/pier/infra_points.geojson` and `public/data/pier/infra_lines.geojson`.

Zero third-party dependencies (Python 3.12 stdlib only).
Includes `--verify` flag performing mathematical GF(256) Reed-Solomon syndrome checks,
BCH format/version checks, fixed-pattern checks, and full matrix-to-URL round-trip
decoding on every generated QR matrix before writing output.
"""

from __future__ import annotations

import argparse
import html
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote

DEFAULT_BASE_URL = "https://ptownharbormaster.github.io/macmillan/"
REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_POINTS_PATH = REPO_ROOT / "public" / "data" / "pier" / "infra_points.geojson"
DEFAULT_LINES_PATH = REPO_ROOT / "public" / "data" / "pier" / "infra_lines.geojson"
DEFAULT_OUT_PATH = REPO_ROOT / "pilot" / "qr" / "pier_qr_stickers.html"

# ---------------------------------------------------------------------------
# GF(256) Arithmetic with Primitive Polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
# ---------------------------------------------------------------------------
GF_PRIMITIVE_POLY = 0x11D
GF_EXP = [0] * 512
GF_LOG = [0] * 256


def _init_gf256() -> None:
    x = 1
    for i in range(255):
        GF_EXP[i] = x
        GF_LOG[x] = i
        x <<= 1
        if x & 0x100:
            x ^= GF_PRIMITIVE_POLY
    for i in range(255, 512):
        GF_EXP[i] = GF_EXP[i - 255]


_init_gf256()


def gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return GF_EXP[GF_LOG[a] + GF_LOG[b]]


def gf_poly_mul(p: list[int], q: list[int]) -> list[int]:
    out = [0] * (len(p) + len(q) - 1)
    for i, a in enumerate(p):
        if a == 0:
            continue
        for j, b in enumerate(q):
            if b != 0:
                out[i + j] ^= gf_mul(a, b)
    return out


def rs_generator_poly(ec_count: int) -> list[int]:
    g = [1]
    for i in range(ec_count):
        g = gf_poly_mul(g, [1, GF_EXP[i]])
    return g


def rs_compute_ec(data: list[int], ec_count: int) -> list[int]:
    gen = rs_generator_poly(ec_count)
    buf = list(data) + [0] * ec_count
    for i in range(len(data)):
        coef = buf[i]
        if coef != 0:
            for j in range(1, len(gen)):
                buf[i + j] ^= gf_mul(gen[j], coef)
    return buf[len(data) :]


def rs_syndromes(codewords: list[int], ec_count: int) -> list[int]:
    """Evaluate C(alpha^i) in GF(256) for i in 0..ec_count-1. Valid blocks give all zeros."""
    syndromes: list[int] = []
    for i in range(ec_count):
        alpha_i = GF_EXP[i]
        acc = 0
        for cw in codewords:
            acc = gf_mul(acc, alpha_i) ^ cw
        syndromes.append(acc)
    return syndromes


# ---------------------------------------------------------------------------
# ISO/IEC 18004 Tables — Error Correction Level M (0b00), Versions 1..10
# ---------------------------------------------------------------------------
EC_LEVEL_M_BITS = 0b00
FORMAT_BCH_POLY = 0x537
FORMAT_XOR_MASK = 0x5412
VERSION_BCH_POLY = 0x1F25

# (version): (total_codewords, ec_per_block, g1_blocks, g1_data, g2_blocks, g2_data, remainder_bits)
VERSION_EC_M_SPECS: dict[int, tuple[int, int, int, int, int, int, int]] = {
    1: (26, 10, 1, 16, 0, 0, 0),
    2: (44, 16, 1, 28, 0, 0, 7),
    3: (70, 26, 1, 44, 0, 0, 7),
    4: (100, 18, 2, 32, 0, 0, 7),
    5: (134, 24, 2, 43, 0, 0, 7),
    6: (172, 16, 4, 27, 0, 0, 7),
    7: (196, 18, 4, 31, 0, 0, 0),
    8: (242, 22, 2, 38, 2, 39, 0),
    9: (292, 22, 3, 36, 2, 37, 0),
    10: (346, 26, 4, 43, 1, 44, 0),
}

ALIGNMENT_POSITIONS: dict[int, list[int]] = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
}


@dataclass(frozen=True)
class QRCodeResult:
    text: str
    version: int
    size: int
    mask_id: int
    penalty_score: int
    matrix: list[list[int]]
    data_blocks: list[list[int]]
    ec_blocks: list[list[int]]


def _select_version_for_bytes(byte_len: int) -> int:
    for version in sorted(VERSION_EC_M_SPECS):
        _, _, g1_b, g1_d, g2_b, g2_d, _ = VERSION_EC_M_SPECS[version]
        total_data_cw = g1_b * g1_d + g2_b * g2_d
        cc_bits = 8 if version <= 9 else 16
        header_bits = 4 + cc_bits
        max_bytes = (total_data_cw * 8 - header_bits) // 8
        if byte_len <= max_bytes:
            return version
    raise ValueError(
        f"Payload ({byte_len} bytes) exceeds max EC Level M Version 10 capacity (213 bytes)"
    )


def _encode_byte_mode_codewords(payload: bytes, version: int) -> list[int]:
    _, _, g1_b, g1_d, g2_b, g2_d, _ = VERSION_EC_M_SPECS[version]
    total_data_cw = g1_b * g1_d + g2_b * g2_d
    total_data_bits = total_data_cw * 8
    cc_bits = 8 if version <= 9 else 16

    bits: list[int] = []

    def push_bits(val: int, width: int) -> None:
        for shift in range(width - 1, -1, -1):
            bits.append((val >> shift) & 1)

    # Byte mode indicator (0100) + character count
    push_bits(0b0100, 4)
    push_bits(len(payload), cc_bits)
    for b in payload:
        push_bits(b, 8)

    # Terminator (up to 4 zero bits)
    terminator_len = min(4, total_data_bits - len(bits))
    bits.extend([0] * terminator_len)

    # Pad to byte boundary
    while len(bits) % 8 != 0:
        bits.append(0)

    # Convert to codewords and add alternating pad bytes 0xEC, 0x11
    codewords = [
        int("".join(str(bit) for bit in bits[i : i + 8]), 2) for i in range(0, len(bits), 8)
    ]
    pad_bytes = (0xEC, 0x11)
    pad_idx = 0
    while len(codewords) < total_data_cw:
        codewords.append(pad_bytes[pad_idx % 2])
        pad_idx += 1

    return codewords


def _split_and_encode_blocks(
    data_cw: list[int], version: int
) -> tuple[list[list[int]], list[list[int]], list[int]]:
    _, ec_len, g1_b, g1_d, g2_b, g2_d, remainder_bits = VERSION_EC_M_SPECS[version]

    data_blocks: list[list[int]] = []
    ec_blocks: list[list[int]] = []
    offset = 0

    for _ in range(g1_b):
        blk = data_cw[offset : offset + g1_d]
        offset += g1_d
        data_blocks.append(blk)
        ec_blocks.append(rs_compute_ec(blk, ec_len))

    for _ in range(g2_b):
        blk = data_cw[offset : offset + g2_d]
        offset += g2_d
        data_blocks.append(blk)
        ec_blocks.append(rs_compute_ec(blk, ec_len))

    assert offset == len(data_cw)

    interleaved: list[int] = []
    max_data_len = max(len(b) for b in data_blocks)
    for col in range(max_data_len):
        for blk in data_blocks:
            if col < len(blk):
                interleaved.append(blk[col])

    for col in range(ec_len):
        for ec_blk in ec_blocks:
            interleaved.append(ec_blk[col])

    bitstream: list[int] = []
    for cw in interleaved:
        for shift in range(7, -1, -1):
            bitstream.append((cw >> shift) & 1)
    bitstream.extend([0] * remainder_bits)

    return data_blocks, ec_blocks, bitstream


def _bch_format_bits(ec_bits: int, mask_id: int) -> int:
    data = ((ec_bits & 0x3) << 3) | (mask_id & 0x7)
    val = data << 10
    for bit_pos in range(14, 9, -1):
        if (val >> bit_pos) & 1:
            val ^= FORMAT_BCH_POLY << (bit_pos - 10)
    raw = (data << 10) | (val & 0x3FF)
    return raw ^ FORMAT_XOR_MASK


def _bch_version_bits(version: int) -> int:
    val = (version & 0x3F) << 12
    for bit_pos in range(17, 11, -1):
        if (val >> bit_pos) & 1:
            val ^= VERSION_BCH_POLY << (bit_pos - 12)
    return ((version & 0x3F) << 12) | (val & 0xFFF)


def _place_finder(matrix: list[list[int]], is_fn: list[list[bool]], top: int, left: int) -> None:
    size = len(matrix)
    for dr in range(-1, 8):
        for dc in range(-1, 8):
            r = top + dr
            c = left + dc
            if not (0 <= r < size and 0 <= c < size):
                continue
            if dr in (-1, 7) or dc in (-1, 7):
                val = 0  # 1-module light separator
            elif dr in (0, 6) or dc in (0, 6):
                val = 1  # outer dark 7x7 ring
            elif dr in (1, 5) or dc in (1, 5):
                val = 0  # inner light 5x5 ring
            else:
                val = 1  # 3x3 dark center
            matrix[r][c] = val
            is_fn[r][c] = True


def _place_alignment(
    matrix: list[list[int]], is_fn: list[list[bool]], center_r: int, center_c: int
) -> None:
    for dr in range(-2, 3):
        for dc in range(-2, 3):
            r = center_r + dr
            c = center_c + dc
            val = 1 if (abs(dr) == 2 or abs(dc) == 2 or (dr == 0 and dc == 0)) else 0
            matrix[r][c] = val
            is_fn[r][c] = True


def _build_base_matrix(version: int) -> tuple[list[list[int]], list[list[bool]]]:
    size = 17 + 4 * version
    matrix = [[0] * size for _ in range(size)]
    is_fn = [[False] * size for _ in range(size)]

    # 1. Three 7x7 finder patterns + 1-module separators
    _place_finder(matrix, is_fn, 0, 0)
    _place_finder(matrix, is_fn, 0, size - 7)
    _place_finder(matrix, is_fn, size - 7, 0)

    # 2. Alignment patterns (skipping the 3 finder corners)
    coords = ALIGNMENT_POSITIONS[version]
    for r in coords:
        for c in coords:
            if is_fn[r][c]:
                continue
            _place_alignment(matrix, is_fn, r, c)

    # 3. Timing strips on row 6 and col 6
    for i in range(8, size - 8):
        bit = 1 if (i % 2 == 0) else 0
        if not is_fn[6][i]:
            matrix[6][i] = bit
            is_fn[6][i] = True
        if not is_fn[i][6]:
            matrix[i][6] = bit
            is_fn[i][6] = True

    # 4. Fixed dark module at (4*version + 9, 8)
    matrix[size - 8][8] = 1
    is_fn[size - 8][8] = True

    # 5. Reserve format information zones (populated per candidate mask)
    for i in range(9):
        if i != 6:
            is_fn[8][i] = True
            is_fn[i][8] = True
    for i in range(size - 8, size):
        is_fn[8][i] = True
    for i in range(size - 7, size):
        is_fn[i][8] = True

    # 6. Version information patterns (Versions >= 7)
    if version >= 7:
        v_bits = _bch_version_bits(version)
        for i in range(18):
            bit = (v_bits >> i) & 1
            a = size - 11 + (i % 3)
            b = i // 3
            matrix[a][b] = bit
            is_fn[a][b] = True
            matrix[b][a] = bit
            is_fn[b][a] = True

    return matrix, is_fn


def _place_data_bits(
    matrix: list[list[int]], is_fn: list[list[bool]], bitstream: list[int]
) -> None:
    size = len(matrix)
    bit_idx = 0
    col = size - 1
    direction = -1  # -1 = upward, +1 = downward

    while col > 0:
        if col == 6:
            col -= 1
        row = (size - 1) if direction == -1 else 0
        while 0 <= row < size:
            for dc in (0, -1):
                c = col + dc
                if not is_fn[row][c]:
                    matrix[row][c] = bitstream[bit_idx]
                    bit_idx += 1
            row += direction
        direction = -direction
        col -= 2

    if bit_idx != len(bitstream):
        raise AssertionError(f"Data placement bit count mismatch: {bit_idx} != {len(bitstream)}")


def _mask_predicate(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return ((r // 2) + (c // 3)) % 2 == 0
    if mask_id == 5:
        return ((r * c) % 2) + ((r * c) % 3) == 0
    if mask_id == 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    if mask_id == 7:
        return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0
    raise ValueError(f"Invalid QR mask_id: {mask_id}")


def _write_format_info(matrix: list[list[int]], ec_bits: int, mask_id: int) -> None:
    size = len(matrix)
    fmt = _bch_format_bits(ec_bits, mask_id)

    # Copy 1 around top-left finder
    copy1_coords = [
        (8, 0),
        (8, 1),
        (8, 2),
        (8, 3),
        (8, 4),
        (8, 5),
        (8, 7),
        (8, 8),
        (7, 8),
        (5, 8),
        (4, 8),
        (3, 8),
        (2, 8),
        (1, 8),
        (0, 8),
    ]
    # Copy 2 around bottom-left and top-right finders
    copy2_coords = [
        (size - 1, 8),
        (size - 2, 8),
        (size - 3, 8),
        (size - 4, 8),
        (size - 5, 8),
        (size - 6, 8),
        (size - 7, 8),
        (8, size - 8),
        (8, size - 7),
        (8, size - 6),
        (8, size - 5),
        (8, size - 4),
        (8, size - 3),
        (8, size - 2),
        (8, size - 1),
    ]

    for idx in range(15):
        bit = (fmt >> (14 - idx)) & 1
        r1, c1 = copy1_coords[idx]
        r2, c2 = copy2_coords[idx]
        matrix[r1][c1] = bit
        matrix[r2][c2] = bit


def _score_penalty(matrix: list[list[int]]) -> int:
    size = len(matrix)
    penalty = 0

    # Rule 1: 5 or more consecutive same-color modules in row or column
    for r in range(size):
        row = matrix[r]
        run_val = row[0]
        run_len = 1
        for c in range(1, size):
            if row[c] == run_val:
                run_len += 1
            else:
                if run_len >= 5:
                    penalty += 3 + (run_len - 5)
                run_val = row[c]
                run_len = 1
        if run_len >= 5:
            penalty += 3 + (run_len - 5)

    for c in range(size):
        run_val = matrix[0][c]
        run_len = 1
        for r in range(1, size):
            if matrix[r][c] == run_val:
                run_len += 1
            else:
                if run_len >= 5:
                    penalty += 3 + (run_len - 5)
                run_val = matrix[r][c]
                run_len = 1
        if run_len >= 5:
            penalty += 3 + (run_len - 5)

    # Rule 2: 2x2 blocks of identical color
    for r in range(size - 1):
        row0 = matrix[r]
        row1 = matrix[r + 1]
        for c in range(size - 1):
            v = row0[c]
            if v == row0[c + 1] == row1[c] == row1[c + 1]:
                penalty += 3

    # Rule 3: Finder-like 1:1:3:1:1 patterns flanked by 4 light modules
    pat_a = (1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0)
    pat_b = (0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1)
    for r in range(size):
        row = matrix[r]
        for c in range(size - 10):
            seg = tuple(row[c : c + 11])
            if seg == pat_a or seg == pat_b:
                penalty += 40
    for c in range(size):
        for r in range(size - 10):
            seg = tuple(matrix[r + k][c] for k in range(11))
            if seg == pat_a or seg == pat_b:
                penalty += 40

    # Rule 4: Deviation of dark module ratio from 50%
    dark = sum(sum(row) for row in matrix)
    total = size * size
    pct = (dark * 100) // total
    prev_mult5 = (pct // 5) * 5
    next_mult5 = prev_mult5 + 5
    penalty += min(abs(prev_mult5 - 50) // 5, abs(next_mult5 - 50) // 5) * 10

    return penalty


def encode_qr(text: str) -> QRCodeResult:
    payload = text.encode("utf-8")
    version = _select_version_for_bytes(len(payload))
    size = 17 + 4 * version

    data_cw = _encode_byte_mode_codewords(payload, version)
    data_blocks, ec_blocks, bitstream = _split_and_encode_blocks(data_cw, version)

    base_matrix, is_fn = _build_base_matrix(version)
    _place_data_bits(base_matrix, is_fn, bitstream)

    best_mask = 0
    best_penalty = 10**9
    best_matrix: list[list[int]] | None = None

    for mask_id in range(8):
        cand = [row[:] for row in base_matrix]
        for r in range(size):
            for c in range(size):
                if not is_fn[r][c] and _mask_predicate(mask_id, r, c):
                    cand[r][c] ^= 1
        _write_format_info(cand, EC_LEVEL_M_BITS, mask_id)
        score = _score_penalty(cand)
        if score < best_penalty:
            best_penalty = score
            best_mask = mask_id
            best_matrix = cand

    assert best_matrix is not None
    return QRCodeResult(
        text=text,
        version=version,
        size=size,
        mask_id=best_mask,
        penalty_score=best_penalty,
        matrix=best_matrix,
        data_blocks=data_blocks,
        ec_blocks=ec_blocks,
    )


def verify_qr_result(qr: QRCodeResult) -> None:
    """
    Rigorous mathematical verification of a generated QR matrix:
      1. GF(256) Reed-Solomon syndromes == 0 on all encoded blocks.
      2. Finder patterns, 1-module separators, timing strips, dark module, and alignment patterns.
      3. Both Format Information copies match and pass BCH(15,5) check; Version Info passes BCH(18,6).
      4. Full reverse zigzag extraction + unmasking + de-interleaving + RS syndrome check == 0
         + Byte-mode URL round-trip decode equality check.
    """
    version = qr.version
    size = qr.size
    m = qr.matrix
    total_cw, ec_len, g1_b, g1_d, g2_b, g2_d, remainder_bits = VERSION_EC_M_SPECS[version]

    # 1. Verify RS syndromes on source data+EC blocks
    for blk_idx, (d_blk, e_blk) in enumerate(zip(qr.data_blocks, qr.ec_blocks)):
        syns = rs_syndromes(d_blk + e_blk, ec_len)
        if any(s != 0 for s in syns):
            raise AssertionError(
                f"RS syndrome failure on block {blk_idx} for {qr.text!r}: {syns}"
            )

    # 2. Verify structural finder/separator/timing/dark/alignment modules
    expected_base, is_fn = _build_base_matrix(version)
    format_reserved: set[tuple[int, int]] = set()
    for i in range(9):
        if i != 6:
            format_reserved.add((8, i))
            format_reserved.add((i, 8))
    for i in range(size - 8, size):
        format_reserved.add((8, i))
    for i in range(size - 7, size):
        format_reserved.add((i, 8))

    for r in range(size):
        for c in range(size):
            if is_fn[r][c] and (r, c) not in format_reserved:
                if m[r][c] != expected_base[r][c]:
                    raise AssertionError(
                        f"Structural pattern mismatch at ({r},{c}) in v{version} QR for {qr.text!r}"
                    )

    # 3. Verify both Format Info copies & BCH(15,5)
    copy1_coords = [
        (8, 0), (8, 1), (8, 2), (8, 3), (8, 4), (8, 5), (8, 7), (8, 8),
        (7, 8), (5, 8), (4, 8), (3, 8), (2, 8), (1, 8), (0, 8),
    ]
    copy2_coords = [
        (size - 1, 8), (size - 2, 8), (size - 3, 8), (size - 4, 8),
        (size - 5, 8), (size - 6, 8), (size - 7, 8),
        (8, size - 8), (8, size - 7), (8, size - 6), (8, size - 5),
        (8, size - 4), (8, size - 3), (8, size - 2), (8, size - 1),
    ]

    def read_fmt(coords: list[tuple[int, int]]) -> int:
        val = 0
        for r, c in coords:
            val = (val << 1) | m[r][c]
        return val

    fmt1 = read_fmt(copy1_coords)
    fmt2 = read_fmt(copy2_coords)
    if fmt1 != fmt2:
        raise AssertionError(f"Format info copies disagree: {fmt1:#06x} != {fmt2:#06x}")

    unmasked_fmt = fmt1 ^ FORMAT_XOR_MASK
    # BCH(15,5) remainder check
    rem = unmasked_fmt
    for bit_pos in range(14, 9, -1):
        if (rem >> bit_pos) & 1:
            rem ^= FORMAT_BCH_POLY << (bit_pos - 10)
    if (rem & 0x3FF) != 0:
        raise AssertionError(f"Format info BCH(15,5) check failed: remainder={rem:#x}")

    decoded_ec = (unmasked_fmt >> 13) & 0x3
    decoded_mask = (unmasked_fmt >> 10) & 0x7
    if decoded_ec != EC_LEVEL_M_BITS or decoded_mask != qr.mask_id:
        raise AssertionError(
            f"Decoded format ({decoded_ec}, {decoded_mask}) != expected (M={EC_LEVEL_M_BITS}, {qr.mask_id})"
        )

    # 4. Extract bits back out of final masked matrix, unmask, de-interleave, check RS & decode URL
    extracted_bits: list[int] = []
    col = size - 1
    direction = -1
    while col > 0:
        if col == 6:
            col -= 1
        row = (size - 1) if direction == -1 else 0
        while 0 <= row < size:
            for dc in (0, -1):
                c = col + dc
                if not is_fn[row][c]:
                    bit = m[row][c]
                    if _mask_predicate(decoded_mask, row, c):
                        bit ^= 1
                    extracted_bits.append(bit)
            row += direction
        direction = -direction
        col -= 2

    expected_bit_len = total_cw * 8 + remainder_bits
    if len(extracted_bits) != expected_bit_len:
        raise AssertionError(
            f"Extracted bitstream length {len(extracted_bits)} != {expected_bit_len}"
        )

    if any(b != 0 for b in extracted_bits[total_cw * 8 :]):
        raise AssertionError("Non-zero remainder padding bits found in matrix")

    extracted_cw = [
        int("".join(str(b) for b in extracted_bits[i : i + 8]), 2)
        for i in range(0, total_cw * 8, 8)
    ]

    # Reverse interleaving
    block_lengths = [g1_d] * g1_b + [g2_d] * g2_b
    num_blocks = len(block_lengths)
    rec_data_blocks: list[list[int]] = [[] for _ in range(num_blocks)]
    rec_ec_blocks: list[list[int]] = [[] for _ in range(num_blocks)]

    idx = 0
    max_d = max(block_lengths)
    for pos in range(max_d):
        for b_i, b_len in enumerate(block_lengths):
            if pos < b_len:
                rec_data_blocks[b_i].append(extracted_cw[idx])
                idx += 1

    for _ in range(ec_len):
        for b_i in range(num_blocks):
            rec_ec_blocks[b_i].append(extracted_cw[idx])
            idx += 1

    assert idx == total_cw

    for b_i in range(num_blocks):
        syns = rs_syndromes(rec_data_blocks[b_i] + rec_ec_blocks[b_i], ec_len)
        if any(s != 0 for s in syns):
            raise AssertionError(f"Round-trip matrix RS syndrome failure on block {b_i}: {syns}")

    # Reconstruct Byte-mode payload
    rec_data_cw = [cw for blk in rec_data_blocks for cw in blk]
    rec_bits: list[int] = []
    for cw in rec_data_cw:
        for shift in range(7, -1, -1):
            rec_bits.append((cw >> shift) & 1)

    mode = int("".join(str(b) for b in rec_bits[0:4]), 2)
    if mode != 0b0100:
        raise AssertionError(f"Decoded mode {mode:#06b} != Byte mode 0b0100")

    cc_bits = 8 if version <= 9 else 16
    char_count = int("".join(str(b) for b in rec_bits[4 : 4 + cc_bits]), 2)
    start = 4 + cc_bits
    payload_bytes = bytes(
        int("".join(str(b) for b in rec_bits[start + i * 8 : start + (i + 1) * 8]), 2)
        for i in range(char_count)
    )
    decoded_text = payload_bytes.decode("utf-8")
    if decoded_text != qr.text:
        raise AssertionError(f"Round-trip URL mismatch: {decoded_text!r} != {qr.text!r}")


def render_qr_svg(qr: QRCodeResult, quiet_zone: int = 4) -> str:
    """
    Render QR matrix as a crisp vector SVG merging horizontal dark runs per row
    to eliminate subpixel anti-aliasing gaps when printed or scaled.
    """
    vb = qr.size + quiet_zone * 2
    path_cmds: list[str] = []
    for r, row in enumerate(qr.matrix):
        y = r + quiet_zone
        c = 0
        while c < qr.size:
            if row[c] == 1:
                start_c = c
                while c < qr.size and row[c] == 1:
                    c += 1
                width = c - start_c
                x = start_c + quiet_zone
                path_cmds.append(f"M{x} {y}h{width}v1h-{width}z")
            else:
                c += 1

    path_d = "".join(path_cmds)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {vb} {vb}" '
        f'width="100%" height="100%" shape-rendering="crispEdges" role="img" '
        f'aria-label="QR code for {html.escape(qr.text)}">'
        f'<rect width="{vb}" height="{vb}" fill="#ffffff"/>'
        f'<path d="{path_d}" fill="#000000"/>'
        f"</svg>"
    )


def build_asset_url(base_url: str, asset_id: str) -> str:
    clean_base = base_url.strip()
    if not clean_base.endswith("/") and "?" not in clean_base:
        clean_base += "/"
    sep = "&" if "?" in clean_base else "?"
    return f"{clean_base}{sep}asset={quote(asset_id, safe='-_.~')}"


def load_assets(points_path: Path, lines_path: Path) -> list[dict[str, Any]]:
    assets: list[dict[str, Any]] = []
    for path, geom_label in ((points_path, "Point"), (lines_path, "Line")):
        data = json.loads(path.read_text(encoding="utf-8"))
        for feat in data.get("features", []):
            props = feat.get("properties") or {}
            asset_id = str(props.get("asset_id") or "").strip()
            if not asset_id:
                continue
            assets.append(
                {
                    "asset_id": asset_id,
                    "name": str(props.get("name") or asset_id),
                    "system": str(props.get("system") or "mechanical"),
                    "asset_type": str(props.get("asset_type") or ""),
                    "mount": str(props.get("mount") or "deck"),
                    "telemetry_mode": str(props.get("telemetry_mode") or "manual"),
                    "sensor_id": props.get("sensor_id"),
                    "as_built_ref": props.get("as_built_ref"),
                    "geometry_kind": geom_label,
                }
            )
    return assets


SYSTEM_BADGE_STYLES: dict[str, tuple[str, str, str]] = {
    "electrical": ("#facc15", "#1e293b", "ELECTRICAL"),
    "water": ("#38bdf8", "#082f49", "WATER"),
    "sewer": ("#e879f9", "#3b0764", "SEWER"),
    "ice": ("#22d3ee", "#083344", "ICE PLANT"),
    "mechanical": ("#94a3b8", "#0f172a", "MECHANICAL"),
}


def format_mount(mount: str) -> str:
    return {
        "deck": "Pier / Upland Deck",
        "under_deck": "Under-Deck Hanger",
        "buried": "Buried Subsurface",
        "float": "Tidal Float-Mounted",
        "building": "Building / Structure",
    }.get(mount, mount)


def build_sticker_sheet_html(
    cards: list[dict[str, Any]], base_url: str, verified: bool
) -> str:
    card_blocks: list[str] = []
    for card in cards:
        bg, fg, sys_label = SYSTEM_BADGE_STYLES.get(
            card["system"], ("#cbd5e1", "#0f172a", card["system"].upper())
        )
        sensor_text = card["sensor_id"] if card["sensor_id"] else "Manual Field Log (No SCADA)"
        mount_text = format_mount(card["mount"])
        url_esc = html.escape(card["url"])

        card_blocks.append(
            f"""
      <article class="sticker" data-asset-id="{html.escape(card['asset_id'])}">
        <div class="sticker-head">
          <span class="sys-pill" style="background:{bg};color:{fg};">{html.escape(sys_label)}</span>
          <span class="qr-meta">QR v{card['version']} · M</span>
        </div>
        <div class="sticker-body">
          <div class="qr-box">
            {card['svg']}
          </div>
          <div class="info">
            <h2 class="asset-name">{html.escape(card['name'])}</h2>
            <dl class="specs">
              <div><dt>Asset ID</dt><dd><code>{html.escape(card['asset_id'])}</code></dd></div>
              <div><dt>Mount</dt><dd>{html.escape(mount_text)}</dd></div>
              <div><dt>Sensor</dt><dd><code>{html.escape(sensor_text)}</code></dd></div>
            </dl>
            <p class="instructions">
              Scan QR with phone camera to open MacMillan Pier 3D Inspector, verify live telemetry, log status, or acknowledge alarm.
            </p>
          </div>
        </div>
        <div class="sticker-foot">
          <a href="{url_esc}" target="_blank" rel="noopener">{url_esc}</a>
        </div>
      </article>"""
        )

    verify_badge = (
        '<span class="verify-pill">RS + BCH + Round-Trip Verified</span>'
        if verified
        else ""
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>MacMillan Pier Infrastructure QR Sticker Sheet ({len(cards)} Assets)</title>
  <style>
    :root {{
      --ink: #0f172a;
      --muted: #475569;
      --border: #cbd5e1;
      --card-bg: #ffffff;
      --page-bg: #f1f5f9;
    }}
    * {{
      box-sizing: border-box;
    }}
    body {{
      margin: 0;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: var(--ink);
      background: var(--page-bg);
    }}
    .toolbar {{
      max-width: 1050px;
      margin: 0 auto 16px auto;
      padding: 12px 16px;
      background: #0f172a;
      color: #f8fafc;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }}
    .toolbar h1 {{
      margin: 0;
      font-size: 16px;
      font-weight: 700;
    }}
    .toolbar-sub {{
      font-size: 12px;
      color: #cbd5e1;
      margin-top: 2px;
    }}
    .toolbar-actions {{
      display: flex;
      align-items: center;
      gap: 10px;
    }}
    .verify-pill {{
      font-size: 11px;
      font-weight: 700;
      background: #166534;
      color: #dcfce7;
      padding: 4px 8px;
      border-radius: 999px;
    }}
    .print-btn {{
      appearance: none;
      border: 1px solid #38bdf8;
      background: #0284c7;
      color: #ffffff;
      font-weight: 700;
      font-size: 13px;
      padding: 7px 14px;
      border-radius: 7px;
      cursor: pointer;
    }}
    .print-btn:hover {{
      background: #0369a1;
    }}
    .sheet {{
      max-width: 1050px;
      margin: 0 auto;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }}
    .sticker {{
      background: var(--card-bg);
      border: 1.5px dashed #94a3b8;
      border-radius: 8px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      break-inside: avoid;
      page-break-inside: avoid;
    }}
    .sticker-head {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 5px;
    }}
    .sys-pill {{
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 0.05em;
      padding: 2px 7px;
      border-radius: 4px;
    }}
    .qr-meta {{
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10px;
      color: var(--muted);
    }}
    .sticker-body {{
      display: grid;
      grid-template-columns: 118px 1fr;
      gap: 11px;
      align-items: center;
    }}
    .qr-box {{
      width: 118px;
      height: 118px;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      padding: 2px;
      background: #ffffff;
    }}
    .info {{
      min-width: 0;
    }}
    .asset-name {{
      margin: 0 0 5px 0;
      font-size: 13.5px;
      line-height: 1.25;
      font-weight: 700;
    }}
    .specs {{
      margin: 0 0 6px 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: 10.5px;
    }}
    .specs > div {{
      display: flex;
      gap: 5px;
      align-items: baseline;
    }}
    .specs dt {{
      font-weight: 700;
      color: var(--muted);
      min-width: 52px;
      flex-shrink: 0;
    }}
    .specs dd {{
      margin: 0;
      overflow-wrap: anywhere;
    }}
    .specs code {{
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10px;
      background: #f1f5f9;
      padding: 1px 4px;
      border-radius: 3px;
    }}
    .instructions {{
      margin: 0;
      font-size: 9.5px;
      line-height: 1.35;
      color: var(--muted);
    }}
    .sticker-foot {{
      border-top: 1px solid #f1f5f9;
      padding-top: 4px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 8.5px;
      color: #334155;
      overflow-wrap: anywhere;
    }}
    .sticker-foot a {{
      color: inherit;
      text-decoration: none;
    }}
    @media (max-width: 720px) {{
      .sheet {{
        grid-template-columns: 1fr;
      }}
    }}
    @page {{
      size: letter portrait;
      margin: 0.35in;
    }}
    @media print {{
      body {{
        background: #ffffff;
        padding: 0;
      }}
      .toolbar {{
        display: none !important;
      }}
      .sheet {{
        max-width: none;
        gap: 8px;
      }}
      .sticker {{
        border: 1px dashed #94a3b8;
        padding: 8px 10px;
      }}
    }}
  </style>
</head>
<body>
  <header class="toolbar">
    <div>
      <h1>Town of Provincetown · MacMillan Pier Infrastructure QR Labels ({len(cards)} Assets)</h1>
      <div class="toolbar-sub">Base URL: <code>{html.escape(base_url)}</code> · ISO/IEC 18004 Byte Mode (EC Level M) · Cut along dashed lines</div>
    </div>
    <div class="toolbar-actions">
      {verify_badge}
      <button type="button" class="print-btn" onclick="window.print()">Print A4 / Letter Sheet</button>
    </div>
  </header>
  <main class="sheet">
{''.join(card_blocks)}
  </main>
</body>
</html>
"""


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate printable ISO/IEC 18004 vector QR sticker sheet for MacMillan Pier assets."
    )
    parser.add_argument(
        "--points",
        type=Path,
        default=DEFAULT_POINTS_PATH,
        help="Path to infra_points.geojson",
    )
    parser.add_argument(
        "--lines",
        type=Path,
        default=DEFAULT_LINES_PATH,
        help="Path to infra_lines.geojson",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=DEFAULT_OUT_PATH,
        help="Output HTML sticker sheet path",
    )
    parser.add_argument(
        "--base-url",
        default=DEFAULT_BASE_URL,
        help="Base URL of the MacMillan Pier 3D Digital Twin",
    )
    parser.add_argument(
        "--verify",
        action="store_true",
        help="Run GF(256) Reed-Solomon syndrome, BCH format, pattern, and matrix-to-URL round-trip checks",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    assets = load_assets(args.points, args.lines)
    if not assets:
        print("Error: no assets found in GeoJSON inputs", file=sys.stderr)
        return 1

    cards: list[dict[str, Any]] = []
    for asset in assets:
        url = build_asset_url(args.base_url, asset["asset_id"])
        qr = encode_qr(url)
        if args.verify:
            verify_qr_result(qr)
        svg = render_qr_svg(qr)
        cards.append(
            {
                **asset,
                "url": url,
                "version": qr.version,
                "mask_id": qr.mask_id,
                "svg": svg,
            }
        )

    out_path: Path = args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_html = build_sticker_sheet_html(cards, args.base_url, verified=args.verify)
    out_path.write_text(out_html, encoding="utf-8")

    status_tag = " [VERIFIED RS+BCH+ROUNDTRIP]" if args.verify else ""
    print(f"Generated {len(cards)} QR asset labels -> {out_path}{status_tag}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
