from __future__ import annotations

import logging
import secrets
import threading
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import quote

logger = logging.getLogger("browser_tasks")


@dataclass
class _BrowserTask:
    task_id: str
    stop_token: str
    target_url: str | None
    task: str
    profile_id: str | None
    browser_mode: Literal["chrome_open", "chromium"]
    stop_url: str
    cancel_event: threading.Event = field(default_factory=threading.Event)
    status: str = "starting"
    summary: str | None = None
    steps_taken: int = 0
    error: str | None = None


class BrowserTaskManager:
    _TERMINAL_STATES = {"success", "failed", "cancelled"}
    _MAX_RETAINED_TASKS = 25

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._tasks: dict[str, _BrowserTask] = {}

    def start(
        self,
        *,
        target_url: str | None,
        task: str,
        profile_id: str | None,
        browser_mode: Literal["chrome_open", "chromium"],
        control_base_url: str,
    ) -> dict[str, str]:
        with self._lock:
            if any(item.status not in self._TERMINAL_STATES for item in self._tasks.values()):
                raise RuntimeError("A browser task is already active.")

            self._prune_tasks()
            task_id = secrets.token_urlsafe(18)
            stop_token = secrets.token_urlsafe(32)
            stop_url = (
                f"{control_base_url.rstrip('/')}/api/agent/browser-tasks/{task_id}/stop"
                f"?token={quote(stop_token)}"
            )
            item = _BrowserTask(
                task_id=task_id,
                stop_token=stop_token,
                target_url=target_url,
                task=task,
                profile_id=profile_id,
                browser_mode=browser_mode,
                stop_url=stop_url,
            )
            self._tasks[task_id] = item
            worker = threading.Thread(target=self._run, args=(item,), daemon=True)
            worker.start()
            return {"task_id": task_id, "status": item.status}

    def _run(self, item: _BrowserTask) -> None:
        with self._lock:
            item.status = "running"

        try:
            from .agent_runner import run_form_agent_sync

            result = run_form_agent_sync(
                target_url=item.target_url,
                profile_id=item.profile_id,
                browser_mode=item.browser_mode,
                browser_task=item.task,
                cancel_event=item.cancel_event,
                browser_stop_url=item.stop_url,
            )
        except Exception as error:
            logger.exception("Browser task %s failed: %s", item.task_id, error)
            with self._lock:
                item.status = "failed"
                item.error = str(error)
            return

        with self._lock:
            item.summary = str(result.get("summary", ""))
            item.steps_taken = int(result.get("steps_taken", 0))
            result_status = result.get("status", "success")
            item.status = "cancelled" if item.cancel_event.is_set() else (
                result_status if result_status in self._TERMINAL_STATES else "failed"
            )
            if item.status == "failed" and not item.error:
                item.error = item.summary or "Browser task returned an invalid status."

    def get(self, task_id: str) -> dict[str, Any] | None:
        with self._lock:
            item = self._tasks.get(task_id)
            if item is None:
                return None
            return {
                "task_id": item.task_id,
                "status": item.status,
                "summary": item.summary,
                "steps_taken": item.steps_taken,
                "error": item.error,
            }

    def cancel(self, task_id: str) -> bool:
        with self._lock:
            item = self._tasks.get(task_id)
            if item is None or item.status in self._TERMINAL_STATES:
                return False
            item.cancel_event.set()
            item.status = "cancelling"
            return True

    def cancel_from_browser(self, task_id: str, token: str | None) -> bool | None:
        with self._lock:
            item = self._tasks.get(task_id)
            if item is None or not token or not secrets.compare_digest(item.stop_token, token):
                return None
        return self.cancel(task_id)

    def _prune_tasks(self) -> None:
        terminal = [
            task_id for task_id, item in self._tasks.items()
            if item.status in self._TERMINAL_STATES
        ]
        for task_id in terminal[: max(0, len(self._tasks) - self._MAX_RETAINED_TASKS + 1)]:
            del self._tasks[task_id]
