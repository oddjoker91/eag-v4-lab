"""64-bit simhash for near-duplicate detection."""
from __future__ import annotations

import hashlib
import re

_WORD = re.compile(r"\w+", re.UNICODE)


def simhash(text: str) -> int:
    words = _WORD.findall(text.lower())
    feats = [" ".join(words[i:i + 3]) for i in range(max(1, len(words) - 2))] if words else [""]
    v = [0] * 64
    for f in feats:
        h = int.from_bytes(hashlib.blake2b(f.encode(), digest_size=8).digest(), "big")
        for i in range(64):
            v[i] += 1 if (h >> i) & 1 else -1
    return sum(1 << i for i in range(64) if v[i] > 0)


def hamming(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def is_near_dup(h: int, others: list[int], threshold: int = 3) -> bool:
    return any(hamming(h, o) <= threshold for o in others)
