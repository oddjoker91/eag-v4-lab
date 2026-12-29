from unittest.mock import Mock

import pytest
import requests

from digest_engine.crypto import decrypt_bytes, encrypt_bytes
from digest_engine.db import CACHE_AAD, DB, ReleaseDB

KEY = b"a" * 32


def asset(name, size=4096, state="uploaded"):
    return {"name": name, "size": size, "state": state, "url": f"https://example.com/{name}"}


@pytest.mark.parametrize("failure", ["request", "verification", None])
def test_upload_preserves_previous_cache_until_verified(tmp_path, failure):
    path = tmp_path / "cache.db"
    DB(path).close()
    old = asset("digest-20260101000000000000-" + "1" * 32 + ".db.enc")
    previous = asset("digest-20260102000000000000-" + "2" * 32 + ".db.enc")
    release = ReleaseDB("owner/engine", "test", KEY)
    release._release = Mock(return_value={
        "assets": [asset("digest.db"), old, previous, asset("notes.txt")],
        "upload_url": "https://example.com/assets{?name}",
    })
    release.s = Mock()

    def upload(_, *, params, data, **kwargs):
        if failure == "request":
            raise requests.HTTPError("upload failed")
        assert params["name"].endswith(".db.enc")
        assert decrypt_bytes(KEY, CACHE_AAD + params["name"], data) == path.read_bytes()
        size = len(data) - (failure == "verification")
        return Mock(json=Mock(return_value=asset(params["name"], size)))

    release.s.post.side_effect = upload
    if failure:
        with pytest.raises((requests.HTTPError, RuntimeError)):
            release.upload(path)
        release.s.delete.assert_not_called()
    else:
        release.upload(path)
        release.s.delete.assert_called_once_with(old["url"], timeout=30)


@pytest.mark.parametrize("legacy_only", [False, True])
def test_download_uses_newest_uploaded_snapshot_or_legacy(tmp_path, legacy_only):
    source = tmp_path / "source.db"
    DB(source).close()
    content = source.read_bytes()
    legacy = asset("digest.db", len(content))
    latest = asset("digest-20260102000000000000-" + "2" * 32 + ".db", len(content))
    incomplete = asset("digest-20260103000000000000-" + "3" * 32 + ".db", state="starter")
    release = ReleaseDB("owner/engine", "test", KEY)
    release._release = Mock(return_value={"assets": [legacy, incomplete] + ([] if legacy_only else [latest])})
    release.s = Mock()
    release.s.get.return_value.content = content
    dest = tmp_path / "download.db"
    assert release.download(dest)
    assert dest.read_bytes() == content
    assert dest.stat().st_mode & 0o777 == 0o600
    assert release.s.get.call_args.args[0] == (legacy if legacy_only else latest)["url"]


def test_migrate_keeps_legacy_until_encrypted_copy_is_verified(tmp_path):
    path = tmp_path / "db.sqlite"
    DB(path).close()
    data = path.read_bytes()
    old = asset("digest.db", len(data))
    name = "digest.db.enc"
    sealed = encrypt_bytes(KEY, CACHE_AAD + name, data).encode()
    replacement = asset(name, len(sealed))
    release = ReleaseDB("owner/engine", "test", KEY)
    release._release = Mock(return_value={"assets": [old], "upload_url": "https://example.com/asset"})
    release.s = Mock()
    release.s.get.side_effect = [Mock(content=data), Mock(content=b"invalid")]
    release.s.post.return_value.json.return_value = replacement
    with pytest.raises(RuntimeError, match="incomplete"):
        release.migrate_plaintext()
    release.s.delete.assert_not_called()

    release._release.return_value["assets"].append(replacement)
    release.s.get.side_effect = [Mock(content=data), Mock(content=sealed)]
    assert release.migrate_plaintext() == 1
    release.s.delete.assert_called_once_with(old["url"], timeout=30)
