"""Human-shaped xdotool input: curved mouse paths, press-hold clicks, jittered typing.

Standard library only. Each planned action is ONE chained xdotool argument list
(a single process), so the added cost is tens of milliseconds, never seconds.
"""

from __future__ import annotations

import math
import os
import random
import threading

_DISABLE_VALUES = {'0', 'false', 'off', 'no'}


def enabled(environ: dict[str, str] = os.environ) -> bool:
    """GROKBOT_HUMAN_INPUT gate; on by default, 0/false/off/no (any case) disables."""
    return environ.get('GROKBOT_HUMAN_INPUT', '').strip().lower() not in _DISABLE_VALUES


class Humanizer:
    """Plans human-shaped xdotool argument lists. Thread-safe."""

    def __init__(self, rng: random.Random | None = None, enabled: bool = True):
        self._rng = rng if rng is not None else random.Random()
        self._enabled = enabled
        self._pos: dict[str, tuple[int, int]] = {}
        self._lock = threading.Lock()

    def remember(self, screen: str, x: int, y: int) -> None:
        with self._lock:
            self._pos[screen] = (int(x), int(y))

    def move_args(self, screen: str, x: int, y: int) -> list[str]:
        x = int(x)
        y = int(y)
        plain = ['mousemove', '--sync', str(x), str(y)]
        with self._lock:
            start = self._pos.get(screen)
            if not self._enabled or start is None:
                self._pos[screen] = (x, y)
                return plain
            dx = x - start[0]
            dy = y - start[1]
            distance = math.hypot(dx, dy)
            if distance < 8:
                self._pos[screen] = (x, y)
                return plain
            steps = min(12, max(4, int(distance) // 40))
            rng = self._rng
            fx, fy = float(start[0]), float(start[1])
            length = distance
            ux, uy = dx / length, dy / length
            side = 1.0 if rng.random() < 0.5 else -1.0
            offset = distance * rng.uniform(0.05, 0.15)
            cx = (fx + x) / 2.0 - uy * offset * side
            cy = (fy + y) / 2.0 + ux * offset * side
            sleeps = [round(rng.uniform(0.006, 0.011), 3) for _ in range(steps)]
            total = sum(sleeps)
            if total > 0.12:
                scale = 0.12 / total
                sleeps = [round(s * scale, 3) for s in sleeps]
            assert sum(sleeps) <= 0.12
            args: list[str] = []
            for i in range(steps - 1):
                t = (i + 1) / steps
                t = t * t * (3 - 2 * t)
                px = (1 - t) * (1 - t) * fx + 2 * (1 - t) * t * cx + t * t * x
                py = (1 - t) * (1 - t) * fy + 2 * (1 - t) * t * cy + t * t * y
                px = int(round(px + rng.uniform(-1, 1)))
                py = int(round(py + rng.uniform(-1, 1)))
                args += ['mousemove', str(px), str(py), 'sleep', f'{sleeps[i]:.3f}']
            args += ['mousemove', '--sync', str(x), str(y)]
            self._pos[screen] = (x, y)
            return args

    def click_args(self, button_args: list[str], double: bool) -> list[str]:
        with self._lock:
            if not self._enabled or double:
                return list(button_args)
            rng = self._rng
            if button_args[:1] != ['click'] or len(button_args) != 2:
                return list(button_args)
            number = button_args[1]
            hold = f'{rng.uniform(0.035, 0.085):.3f}'
            return ['mousedown', number, 'sleep', hold, 'mouseup', number]

    def type_args(self, text: str) -> list[str]:
        plain = ['type', '--delay', '12', '--', text]
        with self._lock:
            if not self._enabled or len(text) > 400 or text == '':
                return plain
            rng = self._rng
            args: list[str] = []
            index = 0
            length = len(text)
            while index < length:
                remaining = length - index
                size = remaining if remaining <= 9 else rng.randint(3, 9)
                if not args:
                    args += ['type', '--delay', str(rng.randint(8, 18)), '--args', '1', '--', text[index:index + size]]
                else:
                    args += ['sleep', f'{rng.uniform(0.005, 0.03):.3f}',
                             'type', '--delay', str(rng.randint(8, 18)), '--args', '1', '--', text[index:index + size]]
                index += size
            return args
