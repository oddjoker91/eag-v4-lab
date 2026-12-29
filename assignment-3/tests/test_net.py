import socket
from unittest.mock import Mock

from digest_engine import net


def test_source_fetcher_uses_a_validated_address_and_retains_tls_hostname(monkeypatch):
    address = ("93.184.215.14", 443)
    resolver = Mock(return_value=[(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", address)])
    connected = Mock()
    monkeypatch.setattr(net.socket, "getaddrinfo", resolver)
    monkeypatch.setattr(net.socket, "socket", Mock(return_value=connected))
    session = net.Fetcher().session
    assert not session.trust_env
    pool = session.get_adapter("https://").poolmanager.connection_from_url("https://example.com")
    connection = pool.ConnectionCls("example.com", port=443, timeout=5)
    assert connection._new_conn() is connected
    assert connection.host == "example.com"
    resolver.assert_called_once_with("example.com", 443, type=socket.SOCK_STREAM)
    connected.connect.assert_called_once_with(address)
