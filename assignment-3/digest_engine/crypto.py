"""Crypto envelope per CONTRACT.md: PBKDF2-SHA256 (600k) -> AES-256-GCM, AAD = repo path."""
from __future__ import annotations

import base64
import json
import os
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ITERATIONS = 600_000
KEY_LEN = 32
SALT_LEN = 16
IV_LEN = 12


def b64e(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def b64d(text: str) -> bytes:
    return base64.b64decode(text, validate=True)


def derive_key(passphrase: str, salt: bytes, iterations: int = ITERATIONS) -> bytes:
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=KEY_LEN, salt=salt, iterations=iterations)
    return kdf.derive(passphrase.encode("utf-8"))


def new_kdf_doc() -> dict[str, Any]:
    return {"v": 1, "kdf": "PBKDF2-SHA256", "iter": ITERATIONS, "salt": b64e(os.urandom(SALT_LEN))}


def key_from_kdf_doc(passphrase: str, kdf_doc: dict[str, Any]) -> bytes:
    if kdf_doc.get("kdf") != "PBKDF2-SHA256" or kdf_doc.get("v") != 1:
        raise ValueError("unsupported kdf.json")
    return derive_key(passphrase, b64d(kdf_doc["salt"]), int(kdf_doc["iter"]))


def encrypt_bytes(key: bytes, path: str, plaintext: bytes, iv: bytes | None = None) -> str:
    iv = iv if iv is not None else os.urandom(IV_LEN)
    if len(iv) != IV_LEN:
        raise ValueError("iv must be 12 bytes")
    ct = AESGCM(key).encrypt(iv, plaintext, path.encode("utf-8"))
    env = {"v": 1, "alg": "AES-256-GCM", "iv": b64e(iv), "ct": b64e(ct)}
    return json.dumps(env, separators=(",", ":"))


def decrypt_bytes(key: bytes, path: str, envelope: str | bytes) -> bytes:
    env = json.loads(envelope)
    if env.get("v") != 1 or env.get("alg") != "AES-256-GCM":
        raise ValueError("unsupported envelope")
    return AESGCM(key).decrypt(b64d(env["iv"]), b64d(env["ct"]), path.encode("utf-8"))


def encrypt_json(key: bytes, path: str, doc: Any) -> str:
    return encrypt_bytes(key, path, json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def decrypt_json(key: bytes, path: str, envelope: str | bytes) -> Any:
    return json.loads(decrypt_bytes(key, path, envelope).decode("utf-8"))
