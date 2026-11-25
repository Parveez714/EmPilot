from fastapi.testclient import TestClient

from app.main import app, browser_task_manager

client = TestClient(app)


def test_health_reports_demo_mode() -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_unknown_fields_are_never_fabricated() -> None:
    response = client.post(
        "/fill-suggestions",
        json={
            "fields": [
                {
                    "id": "field-1",
                    "label": "Passport number",
                    "type": "text",
                    "required": True,
                    "options": [],
                }
            ]
        },
    )
    assert response.status_code == 200
    suggestion = response.json()["suggestions"][0]
    assert suggestion["proposed_value"] == ""
    assert suggestion["confidence"] == 0
    assert suggestion["source"] is None
    assert suggestion["needs_review"] is True


def test_exact_answer_key_match_has_citation() -> None:
    response = client.post(
        "/fill-suggestions",
        json={
            "fields": [
                {
                    "id": "field-1",
                    "label": "Full Name",
                    "type": "text",
                    "required": True,
                    "options": [],
                }
            ]
        },
    )
    assert response.status_code == 200
    suggestion = response.json()["suggestions"][0]
    assert suggestion["proposed_value"] == "Verified Example"
    assert suggestion["confidence"] == 0.9
    assert suggestion["source"]["document_id"] == "test-profile"


def test_invalid_field_type_is_rejected() -> None:
    response = client.post(
        "/fill-suggestions",
        json={"fields": [{"id": "x", "label": "Password", "type": "password"}]},
    )
    assert response.status_code == 422


def test_auth_required_fails_closed(monkeypatch) -> None:
    monkeypatch.setenv("AUTH_REQUIRED", "true")
    response = client.post("/fill-suggestions", json={"fields": []})
    assert response.status_code == 401


def test_browser_task_requires_absolute_http_url() -> None:
    response = client.post(
        "/api/agent/browser-task",
        json={"url": "not-a-url", "task": "Open the page"},
    )
    assert response.status_code == 422


def test_browser_task_starts_in_selected_browser(monkeypatch) -> None:
    calls = {}

    def start(**kwargs):
        calls.update(kwargs)
        return {"task_id": "test-task", "status": "starting"}

    monkeypatch.setattr(browser_task_manager, "start", start)
    local_client = TestClient(app, base_url="http://127.0.0.1")
    response = local_client.post(
        "/api/agent/browser-task",
        headers={
            "Sec-Fetch-Site": "same-origin",
            "X-Desktop-Token": app.state.desktop_task_token,
        },
        json={
            "url": "https://example.test/work",
            "task": "Open the page and find its objectives.",
            "profile_id": "verified-profile",
            "browser_mode": "chromium",
        },
    )

    assert response.status_code == 202
    assert response.json() == {"task_id": "test-task", "status": "starting"}
    assert calls == {
        "target_url": "https://example.test/work",
        "profile_id": "verified-profile",
        "task": "Open the page and find its objectives.",
        "browser_mode": "chromium",
        "control_base_url": "http://127.0.0.1/",
    }


def test_browser_task_rejects_unsupported_browser_mode() -> None:
    local_client = TestClient(app, base_url="http://127.0.0.1")
    response = local_client.post(
        "/api/agent/browser-task",
        headers={
            "Sec-Fetch-Site": "same-origin",
            "X-Desktop-Token": app.state.desktop_task_token,
        },
        json={
            "url": "https://example.test",
            "task": "Read the page",
            "browser_mode": "chrome_profile",
        },
    )
    assert response.status_code == 422


def test_browser_task_requires_dashboard_token() -> None:
    local_client = TestClient(app, base_url="http://127.0.0.1")
    response = local_client.post(
        "/api/agent/browser-task",
        headers={"Sec-Fetch-Site": "same-origin"},
        json={"url": "https://example.test", "task": "Read the page"},
    )
    assert response.status_code == 403
