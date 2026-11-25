import asyncio
import threading
import time
from urllib.parse import parse_qs, urlsplit

from app.browser_tasks import BrowserTaskManager
from app.agent_runner import _install_browser_stop_control, _remove_browser_stop_control


def test_browser_task_can_be_cancelled_with_its_scoped_browser_token(monkeypatch) -> None:
    from app import agent_runner

    runner_started = threading.Event()
    runner_calls = {}

    def wait_for_cancel(**kwargs):
        runner_calls.update(kwargs)
        runner_started.set()
        kwargs["cancel_event"].wait(timeout=2)
        return {"status": "cancelled", "summary": "Browser task cancelled.", "steps_taken": 0}

    monkeypatch.setattr(agent_runner, "run_form_agent_sync", wait_for_cancel)
    manager = BrowserTaskManager()
    started = manager.start(
        target_url="https://example.test",
        profile_id=None,
        task="Read the page.",
        browser_mode="chrome_open",
        control_base_url="http://127.0.0.1:8000/",
    )
    task_id = started["task_id"]

    assert runner_started.wait(timeout=1)
    assert runner_calls["browser_mode"] == "chrome_open"
    assert runner_calls["target_url"] == "https://example.test"
    assert manager.get(task_id)["status"] == "running"

    stop_url = urlsplit(runner_calls["browser_stop_url"])
    stop_token = parse_qs(stop_url.query)["token"][0]
    assert manager.cancel_from_browser(task_id, "incorrect-token") is None
    assert manager.cancel_from_browser(task_id, stop_token) is True

    deadline = time.monotonic() + 1
    while manager.get(task_id)["status"] != "cancelled" and time.monotonic() < deadline:
        time.sleep(0.01)

    assert manager.get(task_id)["status"] == "cancelled"


def test_browser_stop_control_is_removed_after_task(monkeypatch) -> None:
    calls = []

    def request(_daemon_name, _request):
        return {"targetId": "active-tab"}

    def cdp(method, session_id=None, **params):
        calls.append((method, session_id, params))
        if method == "Target.attachToTarget":
            return {"sessionId": "stop-control-session"}
        if method == "Page.addScriptToEvaluateOnNewDocument":
            return {"identifier": "stop-control-script"}
        return {}

    class FakeBrowser:
        def _daemon_name(self):
            return "test-daemon"

        def _cdp(self):
            return cdp

    monkeypatch.setattr("browser_use.browser.browser._daemon_request", request)
    browser = FakeBrowser()

    async def exercise_control():
        control = await _install_browser_stop_control(browser, "http://127.0.0.1:8000/stop?token=secret")
        await _remove_browser_stop_control(browser, *control)

    asyncio.run(exercise_control())

    assert calls[0][0] == "Target.attachToTarget"
    assert calls[1][0] == "Page.addScriptToEvaluateOnNewDocument"
    assert "EmPilot is working - Stop" in calls[1][2]["source"]
    assert "http://127.0.0.1:8000/stop?token=secret" in calls[1][2]["source"]
    assert calls[-3][0] == "Page.removeScriptToEvaluateOnNewDocument"
    assert calls[-1][0] == "Target.detachFromTarget"
