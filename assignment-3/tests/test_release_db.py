from unittest.mock import Mock

import pytest
import requests

from digest_engine.db import DB, ReleaseDB


def asset(name, size=4096, state="uploaded"):
    return {"name": name, "size": size, "state": state, "url": f"https://example.com/{name}"}


@pytest.mark.parametrize("failure", ["request", "verification", None])
def test_upload_preserves_previous_cache_until_verified(tmp_path, failure):
    path = tmp_path / "cache.db"
    DB(path).close()
    old = asset("digest-20260101000000000000-" + "1" * 32 + ".db")
    previous = asset("digest-20260102000000000000-" + "2" * 32 + ".db")
    release = ReleaseDB("owner/engine", "test")
    release._release = Mock(return_value={
        "assets": [asset("digest.db"), old, previous, asset("notes.txt")],
        "upload_url": "https://example.com/assets{?name}",
    })
    release.s = Mock()

    def upload(_, *, params, data, **kwargs):
        if failure == "request":
            raise requests.HTTPError("upload failed")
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
    release = ReleaseDB("owner/engine", "test")
    release._release = Mock(return_value={"assets": [legacy, incomplete] + ([] if legacy_only else [latest])})
    release.s = Mock()
    release.s.get.return_value.content = content
    dest = tmp_path / "download.db"
    assert release.download(dest)
    assert dest.read_bytes() == content
    assert release.s.get.call_args.args[0] == (legacy if legacy_only else latest)["url"]
