from fastapi import FastAPI
from fastapi.testclient import TestClient

from parello.api.web import mount_frontend


def test_frontend_is_served_from_packaged_app_resource_directory(tmp_path, monkeypatch):
    frontend = tmp_path / "frontend"
    assets = frontend / "assets"
    assets.mkdir(parents=True)
    (frontend / "index.html").write_text("<main>packaged Parello</main>", encoding="utf-8")
    (assets / "app.js").write_text("window.packaged = true;", encoding="utf-8")
    monkeypatch.setenv("PARELLO_STATIC_DIR", str(frontend))
    app = FastAPI()
    mount_frontend(app)

    client = TestClient(app)

    assert "packaged Parello" in client.get("/").text
    assert "window.packaged" in client.get("/assets/app.js").text
