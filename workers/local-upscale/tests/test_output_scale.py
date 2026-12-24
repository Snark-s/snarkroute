from __future__ import annotations

from io import BytesIO

from fastapi.testclient import TestClient
from PIL import Image

from app.main import create_app
from tests.test_api import png_bytes, wait_for_terminal

HEADERS = {"Authorization": "Bearer test-token"}


def test_smaller_scale_is_downsampled_from_native_and_larger_is_refused(settings):
    with TestClient(create_app(settings)) as client:
        upload = client.post("/v1/assets", headers={**HEADERS, "Content-Type": "image/png", "X-Filename": "in.png"}, content=png_bytes("RGBA"))
        request = {"model": "4x-realesrgan-x4plus", "input_asset": upload.json()["id"], "tile_size": 64, "tile_overlap": 8}
        for scale in (2, 3, 4):
            created = client.post("/v1/jobs", headers=HEADERS, json={**request, "scale": scale})
            job = wait_for_terminal(client, created.json()["id"], HEADERS)
            content = client.get(f"/v1/jobs/{job['id']}/content", headers=HEADERS).content
            with Image.open(BytesIO(content)) as image:
                assert image.size == (6 * scale, 5 * scale)
                assert image.mode == "RGBA"
        refused = client.post("/v1/jobs", headers=HEADERS, json={**request, "scale": 5})
        assert refused.json()["error"]["code"] == "invalid_parameters"
