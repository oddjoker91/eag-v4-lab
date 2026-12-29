"""Local BM25 and embedding retrieval over already-filtered editions."""
from __future__ import annotations

import math
import os
import re
import sqlite3
import struct
from contextlib import closing
from functools import lru_cache
from logging import getLogger
from pathlib import Path
from threading import Lock
from time import perf_counter

from .briefing_tools import BriefingToolError, CachedPost

MODEL = "BAAI/bge-small-en-v1.5"
MODEL_VERSION = f"{MODEL}:fastembed-0.10.0"
LOCK = Lock()
MAX_CANDIDATES = 20
DIM = 384
log = getLogger("digest.semantic_search")
STOP_WORDS = frozenset("a an and are as at be by for from in is it of on or that the this to was were with".split())


def weights() -> tuple[float, float]:
    try:
        values = [float(os.getenv(name, "0.5"))
                  for name in ("DIGEST_SEARCH_BM25_WEIGHT", "DIGEST_SEARCH_VECTOR_WEIGHT")]
    except ValueError as exc:
        raise ValueError("Digest search weights must be finite nonnegative numbers.") from exc
    if any(not math.isfinite(value) or value < 0 for value in values) or not any(values):
        raise ValueError("Digest search weights must be finite and nonnegative, with at least one positive weight.")
    a, b = (value / max(values) for value in values)
    return a / (a + b), b / (a + b)


@lru_cache(maxsize=1)
def _encoder(cache: Path):
    from fastembed import TextEmbedding

    return TextEmbedding(model_name=MODEL, cache_dir=str(cache), threads=2)


def fill_embeddings(path: Path, *, batch_size: int = 32) -> int:
    if not weights()[1]:
        return 0
    with closing(sqlite3.connect(path)) as db:
        rows = db.execute(
            "SELECT id, title, excerpt FROM versions WHERE embedding IS NULL OR embedding_model IS NOT ? "
            "ORDER BY COALESCE(published_at, seen_at) DESC, id LIMIT ?", (MODEL_VERSION, batch_size),
        ).fetchall()
    if not rows:
        return 0
    texts = [title if title == excerpt else f"{title}\n{excerpt}" for _, title, excerpt in rows]
    with LOCK:
        embeddings = list(_encoder(path.parent / "embedding-models").passage_embed(texts, batch_size=batch_size))
    updates = [(MODEL_VERSION, struct.pack(f"<{DIM}f", *vector), row[0])
               for row, vector in zip(rows, embeddings, strict=True)]
    with closing(sqlite3.connect(path)) as db, db:
        db.executemany("UPDATE versions SET embedding_model=?, embedding=? WHERE id=?", updates)
    return len(updates)


def _bm25(posts: list[CachedPost], topic: str) -> list[str]:
    tokens = list(dict.fromkeys(token for token in re.findall(r"[^\W_]+", topic.casefold())
                                if token not in STOP_WORDS))[:32]
    if not tokens:
        return []
    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE VIRTUAL TABLE corpus USING fts5(post_id UNINDEXED, title, excerpt)")
        db.executemany("INSERT INTO corpus VALUES (?,?,?)",
                       [(post.id, post.title, "" if post.title == post.excerpt else post.excerpt) for post in posts])
        return [row[0] for row in db.execute(
            "SELECT post_id FROM corpus WHERE corpus MATCH ? ORDER BY bm25(corpus), post_id LIMIT ?",
            (" OR ".join(f'"{token}"' for token in tokens), MAX_CANDIDATES),
        )]


def _vector(path: Path, posts: list[CachedPost], topic: str, minimum: float) -> tuple[list[str], int]:
    versions = {post.archive_version: post.id for post in posts if post.archive_version}
    if not versions:
        return [], 0
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as db:
        rows = db.execute(
            "SELECT id, embedding FROM versions WHERE embedding_model=? AND embedding IS NOT NULL AND id IN ("
            + ",".join("?" for _ in versions) + ")", (MODEL_VERSION, *versions),
        ).fetchall()
    if not rows:
        return [], 0
    with LOCK:
        query = next(iter(_encoder(path.parent / "embedding-models").query_embed(topic)))
    qnorm = math.sqrt(sum(float(x) ** 2 for x in query))
    scores = []
    for version_id, blob in rows:
        vector = struct.unpack(f"<{DIM}f", blob)
        norm = math.sqrt(sum(x * x for x in vector))
        if qnorm and norm:
            score = sum(x * float(y) for x, y in zip(vector, query, strict=True)) / (qnorm * norm)
            if score >= minimum:
                scores.append((score, versions[version_id]))
    return [ident for _, ident in sorted(scores, key=lambda pair: (-pair[0], pair[1]))[:MAX_CANDIDATES]], len(rows)


def fuse(keyword: list[str], vector: list[str], split: tuple[float, float]) -> list[str]:
    scores = {}
    for weight, ranking in zip(split, (keyword, vector), strict=True):
        if weight:
            for rank, ident in enumerate(dict.fromkeys(ranking), 1):
                scores[ident] = scores.get(ident, 0) + weight / (60 + rank)
    return sorted(scores, key=lambda ident: (-scores[ident], ident))[:MAX_CANDIDATES]


def search(path: Path, posts: list[CachedPost], topic: str) -> tuple[list[CachedPost], dict]:
    start = perf_counter()
    keyword_weight, vector_weight = weights()
    minimum = float(os.getenv("DIGEST_SEARCH_MIN_SIMILARITY", "0.60"))
    if not math.isfinite(minimum) or not 0 <= minimum <= 1:
        raise ValueError("Digest minimum search similarity must be between 0 and 1.")
    keyword = _bm25(posts, topic) if keyword_weight else []
    vector, coverage = [], 0
    if vector_weight:
        try:
            vector, coverage = _vector(path, posts, topic, minimum)
        except Exception as error:
            if not keyword_weight:
                raise BriefingToolError("The local embedding search is unavailable. Try again after indexing.") from error
            log.warning("Digest vector search unavailable (%s). Using keywords.", type(error).__name__)
        if coverage < len(posts) and not keyword_weight:
            raise BriefingToolError(f"Vector search is still indexing this scope ({coverage}/{len(posts)} posts ready). Try again shortly.")
    split = (keyword_weight, vector_weight) if coverage else (1.0, 0.0)
    ranking = fuse(keyword, vector, split)
    lookup = {post.id: post for post in posts}
    return [lookup[ident] for ident in ranking], {
        "eligible": len(posts), "keyword_hits": len(keyword), "vector_hits": len(vector),
        "vector_coverage": coverage, "bm25_weight": split[0], "vector_weight": split[1],
        "keyword_fallback": bool(vector_weight and not coverage),
        "partial_vectors": bool(vector_weight and coverage < len(posts)),
        "per_path_top_k": MAX_CANDIDATES, "fusion_top_k": MAX_CANDIDATES,
        "shortlisted": len(ranking), "embedding_model": MODEL_VERSION if coverage else None,
        "elapsed_ms": round((perf_counter() - start) * 1000),
    }
