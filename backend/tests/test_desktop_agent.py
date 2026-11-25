import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.desktop_agent import (
    DesktopTaskManager,
    DesktopTaskInput,
    ProposedAction,
    _action_signature,
    _execute_action,
    _press_key_combination,
    _screenshots_match,
    _validate_action,
)
from app.main import app, desktop_task_manager

client = TestClient(app, base_url="http://127.0.0.1")


def test_desktop_task_accepts_only_supported_reference_files() -> None:
    request = DesktopTaskInput(
        task="Read the sheet and update the objectives.",
        files=[{"name": "objectives.csv", "content": "Objective,Value"}],
    )
    assert request.files[0].name == "objectives.csv"

    with pytest.raises(ValidationError):
        DesktopTaskInput(
            task="Read this file.",
            files=[{"name": "objectives.xlsx", "content": "not supported"}],
        )


def test_action_signature_ignores_changing_descriptions() -> None:
    first = ProposedAction(kind="click", description="Open a tab", x=10, y=20)
    second = ProposedAction(kind="click", description="Click the new tab button", x=10, y=20)
    assert _action_signature(first) == _action_signature(second)


def test_desktop_task_rejects_oversized_file_context(monkeypatch) -> None:
    monkeypatch.setattr("app.desktop_agent.platform.system", lambda: "Windows")
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    request = DesktopTaskInput(
        task="Review the selected content.",
        files=[{"name": "notes.txt", "content": "x" * 25000}] * 3,
    )
    with pytest.raises(ValueError, match="total no more than"):
        desktop_task_manager.start(request)


def test_unknown_rag_profile_is_not_replaced_with_another_profile(monkeypatch) -> None:
    monkeypatch.setattr("app.desktop_agent.platform.system", lambda: "Windows")
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(
        "app.agent_runner.get_available_profiles",
        lambda: {"profiles": [{"id": "known-profile"}]},
    )

    with pytest.raises(ValueError, match="not available"):
        DesktopTaskManager().start(
            DesktopTaskInput(task="Use the selected dossier.", profile_id="unknown-profile")
        )


def test_desktop_actions_are_bounded() -> None:
    _validate_action(
        ProposedAction(kind="click", description="Click the Save button", x=10, y=20),
        100,
        100,
    )

    with pytest.raises(ValueError, match="outside"):
        _validate_action(
            ProposedAction(kind="click", description="Click outside", x=100, y=20),
            100,
            100,
        )

    with pytest.raises(ValueError, match="not allowed"):
        _validate_action(
            ProposedAction(kind="press", description="Run a command", key="win+r"),
            100,
            100,
        )

    with pytest.raises(ValueError, match="not allowed"):
        _validate_action(
            ProposedAction(kind="press", description="Cancel task", key="esc"),
            100,
            100,
        )


def test_stale_screen_detection() -> None:
    from PIL import Image
    import io

    def png(color):
        output = io.BytesIO()
        Image.new("RGB", (64, 64), color).save(output, format="PNG")
        return output.getvalue()

    assert _screenshots_match(png("black"), png("black"))
    assert not _screenshots_match(png("black"), png("white"))


def test_text_and_key_actions_generate_limited_input(monkeypatch) -> None:
    events = []
    monkeypatch.setattr("app.desktop_agent._send_keyboard_inputs", lambda values: events.extend(values))

    _execute_action(
        ProposedAction(kind="type", description="Type text", text="A🙂"),
        (100, 100),
        (100, 100),
    )
    assert events == [
        (ord("A"), 0x0004),
        (ord("A"), 0x0006),
        (0xD83D, 0x0004),
        (0xD83D, 0x0006),
        (0xDE42, 0x0004),
        (0xDE42, 0x0006),
    ]

    events.clear()
    _press_key_combination("ctrl+s")
    assert events == [(0x11, 0), (ord("S"), 0), (ord("S"), 2), (0x11, 2)]


def test_windows_keyboard_input_encodes_virtual_and_unicode_keys(monkeypatch) -> None:
    import ctypes
    from types import SimpleNamespace

    import app.desktop_agent as desktop_agent

    captured = []

    class FakeUser32:
        def SendInput(self, count, inputs, _size):
            captured.extend(
                (
                    inputs[index].value.keyboard.virtual_key,
                    inputs[index].value.keyboard.scan_code,
                    inputs[index].value.keyboard.flags,
                )
                for index in range(count)
            )
            return count

    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=FakeUser32()))
    desktop_agent._send_keyboard_inputs([(0x263A, 0x0004), (ord("S"), 0)])
    assert captured == [(0, 0x263A, 0x0004), (ord("S"), 0, 0)]


def test_task_executes_actions_without_per_action_approval(monkeypatch) -> None:
    import threading

    import app.desktop_agent as desktop_agent

    manager = DesktopTaskManager()
    task_id = "test-task"
    cancel_event = threading.Event()
    manager._tasks[task_id] = {
        "status": "starting",
        "message": "",
        "actions": [],
        "result": None,
        "error": None,
    }
    manager._cancel_events[task_id] = cancel_event
    manager._active_task = task_id

    actions = iter(
        [
            ProposedAction(kind="click", description="Click Save", x=10, y=10),
            ProposedAction(kind="type", description="Enter the objective", text="Objective text"),
            ProposedAction(kind="finish", description="Finished", result="Saved."),
        ]
    )
    executions = []
    monkeypatch.setattr(desktop_agent, "START_DELAY_SECONDS", 0)
    monkeypatch.setattr(
        desktop_agent,
        "_capture_screen",
        lambda *_: (b"screen", (100, 100), (100, 100), (0, 0)),
    )
    monkeypatch.setattr(manager, "_stream_live_frames", lambda *_: None)
    monkeypatch.setattr(desktop_agent, "_request_action", lambda *args: next(actions))
    monkeypatch.setattr(desktop_agent, "_screenshots_match", lambda *_: False)
    monkeypatch.setattr(desktop_agent, "_execute_action", lambda *args: executions.append(args))

    manager._run_task(task_id, "Save this sheet.", "", cancel_event)

    result = manager.get(task_id)
    assert len(executions) == 2
    assert result["actions"] == [
        {"kind": "click", "description": "Click Save", "status": "executed", "x": 10, "y": 10},
        {"kind": "type", "description": "Enter the objective", "status": "executed", "text": "Objective text"},
    ]
    assert result["screen_size"] == (100, 100)
    assert "screenshot" not in result
    assert "live_frame" not in result
    assert result["status"] == "completed"
    assert result["result"] == "Saved."


def test_repeated_action_on_unchanged_screen_stops_instead_of_looping(monkeypatch) -> None:
    import threading

    import app.desktop_agent as desktop_agent

    manager = DesktopTaskManager()
    task_id = "stalled-task"
    cancel_event = threading.Event()
    manager._tasks[task_id] = {
        "status": "starting",
        "message": "",
        "actions": [],
        "result": None,
        "error": None,
        "screen_size": None,
    }
    manager._cancel_events[task_id] = cancel_event
    manager._active_task = task_id

    repeated_actions = iter([
        ProposedAction(kind="click", description="Open a new tab", x=10, y=10),
        ProposedAction(kind="click", description="Click the new tab button", x=10, y=10),
    ])
    monkeypatch.setattr(desktop_agent, "START_DELAY_SECONDS", 0)
    monkeypatch.setattr(
        desktop_agent,
        "_capture_screen",
        lambda *_: (b"same-screen", (100, 100), (100, 100), (0, 0)),
    )
    monkeypatch.setattr(manager, "_stream_live_frames", lambda *_: None)
    monkeypatch.setattr(desktop_agent, "_request_action", lambda *args: next(repeated_actions))
    monkeypatch.setattr(desktop_agent, "_screenshots_match", lambda *_: True)
    executions = []
    monkeypatch.setattr(desktop_agent, "_execute_action", lambda *args: executions.append(args))

    manager._run_task(task_id, "Open a new tab.", "", cancel_event)

    result = manager.get(task_id)
    assert len(executions) == 1
    assert result["status"] == "stalled"
    assert "No visible progress" in result["message"]


def test_click_coordinates_include_active_window_origin(monkeypatch) -> None:
    import ctypes
    from types import SimpleNamespace

    import app.desktop_agent as desktop_agent

    positions = []

    class FakeUser32:
        def SetCursorPos(self, x, y):
            positions.append((x, y))
            return 1

        def mouse_event(self, *_args):
            return None

    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=FakeUser32()))
    monkeypatch.setattr(desktop_agent, "_get_cursor_position", lambda: (0, 0))
    monkeypatch.setattr(desktop_agent, "CURSOR_MOVE_DURATION_SECONDS", 0)
    _execute_action(
        ProposedAction(kind="click", description="Click target", x=50, y=25),
        (200, 100),
        (100, 50),
        (20, 30),
    )
    assert positions == [(120, 80)]


def test_cancel_during_cursor_motion_does_not_click(monkeypatch) -> None:
    import ctypes
    import threading
    from types import SimpleNamespace

    import app.desktop_agent as desktop_agent

    click_events = []
    cancel_event = threading.Event()

    class FakeUser32:
        def mouse_event(self, *args):
            click_events.append(args)

    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=FakeUser32()))

    def cancel_during_move(*_args):
        cancel_event.set()
        return False

    monkeypatch.setattr(desktop_agent, "_move_cursor", cancel_during_move)
    completed = _execute_action(
        ProposedAction(kind="click", description="Click target", x=50, y=25),
        (100, 100),
        (100, 100),
        cancel_event=cancel_event,
    )
    assert completed is False
    assert click_events == []


def test_cancel_interrupts_long_typing_action(monkeypatch) -> None:
    import threading

    import app.desktop_agent as desktop_agent

    cancel_event = threading.Event()
    sent_batches = []

    def send_batch(events):
        sent_batches.append(events)
        cancel_event.set()

    monkeypatch.setattr(desktop_agent, "_send_keyboard_inputs", send_batch)
    completed = _execute_action(
        ProposedAction(kind="type", description="Type text", text="x" * 20),
        (100, 100),
        (100, 100),
        cancel_event=cancel_event,
    )
    assert completed is False
    assert len(sent_batches) == 1
    assert len(sent_batches[0]) == 32


def test_live_frame_stream_tracks_real_cursor_without_leaking_frame_in_status(monkeypatch) -> None:
    import threading

    import app.desktop_agent as desktop_agent

    manager = DesktopTaskManager()
    task_id = "live-frame-task"
    manager._tasks[task_id] = {
        "status": "running",
        "actions": [],
        "live_frame": None,
        "live_cursor": None,
        "screen_size": None,
    }
    stop_event = threading.Event()
    monkeypatch.setattr(
        desktop_agent,
        "_capture_screen",
        lambda *_: (b"jpeg-frame", (200, 100), (100, 50), (20, 30)),
    )
    monkeypatch.setattr(desktop_agent, "LIVE_FRAME_INTERVAL_SECONDS", 0)

    def stop_after_capture():
        stop_event.set()
        return (120, 80)

    monkeypatch.setattr(desktop_agent, "_get_cursor_position", stop_after_capture)
    manager._stream_live_frames(task_id, stop_event)

    frame = manager.get_live_frame(task_id)
    assert frame == (b"jpeg-frame", (50, 25), (100, 50))
    assert "live_frame" not in manager.get(task_id)


def test_escape_key_stops_active_desktop_task(monkeypatch) -> None:
    import ctypes
    import threading
    from types import SimpleNamespace

    manager = DesktopTaskManager()
    task_id = "escape-task"
    cancel_event = threading.Event()
    manager._tasks[task_id] = {"status": "running", "message": "", "actions": []}
    manager._cancel_events[task_id] = cancel_event
    monkeypatch.setattr(
        ctypes,
        "windll",
        SimpleNamespace(user32=SimpleNamespace(GetAsyncKeyState=lambda _key: 0x8000)),
    )

    manager._watch_escape(task_id, cancel_event)
    assert cancel_event.is_set()
    assert manager.get(task_id)["status"] == "stopping"


def test_pause_resume_and_stop_change_task_state() -> None:
    import threading

    manager = DesktopTaskManager()
    task_id = "pause-task"
    manager._tasks[task_id] = {"status": "running", "message": "", "actions": []}
    manager._pause_events[task_id] = threading.Event()
    manager._cancel_events[task_id] = threading.Event()

    assert manager.pause(task_id)
    assert manager.get(task_id)["status"] == "paused"
    assert manager.resume(task_id)
    assert manager.get(task_id)["status"] == "running"
    assert manager.pause(task_id)
    assert manager.cancel(task_id)
    assert manager.get(task_id)["status"] == "stopping"


def test_desktop_task_control_endpoints() -> None:
    import threading
    import uuid

    task_id = str(uuid.uuid4())
    with desktop_task_manager._lock:
        desktop_task_manager._tasks[task_id] = {"status": "running", "message": "", "actions": []}
        desktop_task_manager._pause_events[task_id] = threading.Event()
        desktop_task_manager._cancel_events[task_id] = threading.Event()
    headers = {
        "Sec-Fetch-Site": "same-origin",
        "X-Desktop-Token": app.state.desktop_task_token,
    }

    try:
        assert client.post(f"/api/desktop/tasks/{task_id}/pause", headers=headers).status_code == 200
        assert client.post(f"/api/desktop/tasks/{task_id}/resume", headers=headers).status_code == 200
        assert client.post(f"/api/desktop/tasks/{task_id}/pause", headers=headers).status_code == 200
        assert client.post(f"/api/desktop/tasks/{task_id}/cancel", headers=headers).status_code == 200
    finally:
        with desktop_task_manager._lock:
            desktop_task_manager._tasks.pop(task_id, None)
            desktop_task_manager._pause_events.pop(task_id, None)
            desktop_task_manager._cancel_events.pop(task_id, None)


def test_desktop_api_requires_the_dashboard_token() -> None:
    response = client.get(
        "/api/desktop/tasks/unknown",
        headers={"Sec-Fetch-Site": "same-origin"},
    )
    assert response.status_code == 403


def test_desktop_frame_endpoint_returns_live_jpeg_and_cursor_headers() -> None:
    import uuid

    task_id = str(uuid.uuid4())
    with desktop_task_manager._lock:
        desktop_task_manager._tasks[task_id] = {
            "status": "running",
            "actions": [],
            "live_frame": b"jpeg-frame",
            "live_cursor": (12, 34),
            "screen_size": (640, 480),
        }
    headers = {
        "Sec-Fetch-Site": "same-origin",
        "X-Desktop-Token": app.state.desktop_task_token,
    }
    try:
        response = client.get(f"/api/desktop/tasks/{task_id}/frame", headers=headers)
        assert response.status_code == 200
        assert response.content == b"jpeg-frame"
        assert response.headers["content-type"] == "image/jpeg"
        assert response.headers["x-cursor-x"] == "12"
        assert response.headers["x-cursor-y"] == "34"
        assert response.headers["x-frame-width"] == "640"
        assert response.headers["x-frame-height"] == "480"
    finally:
        with desktop_task_manager._lock:
            desktop_task_manager._tasks.pop(task_id, None)


def test_desktop_api_rejects_cross_site_requests_even_with_a_token() -> None:
    response = client.get(
        "/api/desktop/tasks/unknown",
        headers={
            "Sec-Fetch-Site": "cross-site",
            "X-Desktop-Token": app.state.desktop_task_token,
        },
    )
    assert response.status_code == 403


def test_desktop_api_rejects_non_loopback_hosts() -> None:
    remote_client = TestClient(app, base_url="http://attacker.example")
    response = remote_client.get(
        "/api/desktop/tasks/unknown",
        headers={
            "Sec-Fetch-Site": "same-origin",
            "X-Desktop-Token": app.state.desktop_task_token,
        },
    )
    assert response.status_code == 403


def test_dashboard_embeds_token_without_placeholder() -> None:
    response = client.get("/agent")
    assert response.status_code == 200
    assert "__DESKTOP_TASK_TOKEN__" not in response.text
    assert app.state.desktop_task_token in response.text
    assert 'id="browserModeButton"' in response.text
    assert 'id="systemModeButton"' in response.text
    assert "/api/agent/browser-task" in response.text


def test_dashboard_rejects_cross_site_reads_of_its_token() -> None:
    response = client.get("/agent", headers={"Sec-Fetch-Site": "cross-site"})
    assert response.status_code == 403


def test_desktop_start_reports_busy_state(monkeypatch) -> None:
    def reject_start(_request):
        raise RuntimeError("A desktop task is already active.")

    monkeypatch.setattr(desktop_task_manager, "start", reject_start)
    response = client.post(
        "/api/desktop/tasks",
        headers={
            "Sec-Fetch-Site": "same-origin",
            "X-Desktop-Token": app.state.desktop_task_token,
        },
        json={"task": "Save the current sheet.", "files": []},
    )
    assert response.status_code == 409
