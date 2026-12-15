from scripts.verify_no_network import external_target


def test_external_target_ignores_loopback_and_unix_records_external():
    assert external_target("socket.connect", (None, ("127.0.0.1", 80))) is None
    assert external_target("socket.connect", (None, ("::1", 80, 0, 0))) is None
    assert external_target("socket.connect", (None, "/tmp/sock")) is None
    assert external_target("socket.getaddrinfo", ("localhost", 80, 0, 0, 0, 0)) is None
    assert external_target("socket.bind", (None, ("8.8.8.8", 1))) is None
    assert external_target("socket.connect", (None, ("1.1.1.1", 443))) == ("1.1.1.1", 443)
    assert external_target("socket.getaddrinfo", ("huggingface.co", 443, 0, 0, 0, 0)) == ("huggingface.co", 443)
    assert external_target("socket.sendto", (None, b"x", ("8.8.8.8", 53))) == ("8.8.8.8", 53)
