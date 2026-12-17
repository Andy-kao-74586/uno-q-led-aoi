"""WebUI and LED control for the UNO Q matrix inspection app."""

import random
from atexit import register
from pathlib import Path
from threading import Lock, Thread, Timer
from time import monotonic, sleep
from uuid import uuid4

from arduino.app_bricks.web_ui import WebUI
from arduino.app_utils import App, Bridge

try:
    from arduino.app_utils import Leds
except ImportError:
    Leds = None

N = 104
COLS = 13
BATCH_PHASES = 8
REGIONS = tuple(
    dict(label=f'{chr(65 + row)}{column + 1}', top=top, left=left, height=height, width=width)
    for row, (top, height) in enumerate(((0, 3), (3, 3), (6, 2)))
    for column, (left, width) in enumerate(((0, 5), (5, 5), (10, 3)))
)
# A stationary asymmetric stencil. Indices are zero-based and row-major.
PATTERN_DARK = frozenset({
    2, 10, 17, 20, 27, 31, 37, 42,
    51, 52, 59, 67, 74, 85, 94, 100,
})

STATUS_COLORS = {
    'running': (0, 0, 1),
    'pass': (0, 1, 0),
    'fail': (1, 0, 0),
    'skip': (1, 1, 0),
}

ui = WebUI()
matrix_lock = Lock()
revision = uuid4().hex
matrix_fault = ''
rgb2_snapshot = None
rgb2_timer = None
RGB2_NAMES = (
    ('unoq:panic-red2', 'red:panic'),
    ('unoq:wlan-green2', 'green:wlan'),
    ('unoq:bt-blue2', 'blue:bt'),
)


def batch_pattern(phase):
    # The two passes use different diagonal groups. Every phase has 26 dark
    # sites, and every position is dark once per pass.
    direction = 1 if phase < 4 else -1
    return [int((i % COLS + direction * (i // COLS)) % 4 != phase % 4)
            for i in range(N)]


def rectangle_pattern(region):
    top, left = region['top'], region['left']
    return [int(not (top <= i // COLS < top + region['height'] and left <= i % COLS < left + region['width']))
            for i in range(N)]


def write_matrix(bits, level=7):
    words = [sum(bits[j + k] << k for k in range(26))
             for j in range(0, N, 26)]
    if level == 7:
        return Bridge.call('set_matrix', *words)
    if level == 4:
        return Bridge.call('set_matrix_dim', *words)
    return Bridge.call('set_matrix_level', level, *words)


def blink_matrix(token, phase):
    global matrix_fault
    deadline = monotonic()
    for tick in range(12):
        sleep(max(0, deadline - monotonic()))
        with matrix_lock:
            if revision != token:
                return
            bits = [1] * N if tick % 2 == 0 else batch_pattern(phase)
            try:
                if write_matrix(bits) is not True:
                    raise RuntimeError('MCU 未確認閃爍指令')
            except Exception as exc:
                matrix_fault = str(exc)
                return
        deadline += 0.5
    sleep(max(0, deadline - monotonic()))
    with matrix_lock:
        if revision == token:
            try:
                if write_matrix([1] * N) is not True:
                    raise RuntimeError('MCU 未確認結束閃爍')
            except Exception as exc:
                matrix_fault = str(exc)


def display(mode: str, n: int = 5, token: str = '', level: int = 4, count: int = 4, trial: str = ''):
    global revision, matrix_fault
    if mode not in ('off', 'on', 'locate_dim', 'random', 'single', 'pattern', 'state', 'batch', 'batch_ref',
                    'batch_compare', 'rect_on', 'rect_off', 'rect_fault', 'shade', 'blink', 'stop_blink'):
        return {'ok': False, 'error': '不支援的點矩陣模式'}
    if mode == 'random' and not 0 <= n <= 20:
        return {'ok': False, 'error': '模擬壞點數必須介於 0 與 20'}
    if mode == 'single' and not 0 <= n < N:
        return {'ok': False, 'error': 'LED 索引必須介於 0 與 103'}
    if mode in ('batch', 'batch_compare') and not 0 <= n < BATCH_PHASES:
        return {'ok': False, 'error': '全檢輪次超出範圍'}
    if mode in ('rect_off', 'rect_fault') and not 0 <= n < len(REGIONS):
        return {'ok': False, 'error': '區塊編號超出範圍'}
    if mode == 'rect_fault' and count not in (0, 4, 5):
        return {'ok': False, 'error': '區內模擬支援 0、4 或 5 顆暗點'}
    if mode in ('rect_on', 'rect_off', 'rect_fault') and level not in (2, 4, 7):
        return {'ok': False, 'error': '矩形檢測亮度設定無效'}
    if mode == 'shade' and not 0 <= n < 3:
        return {'ok': False, 'error': '亮度測試輪次超出範圍'}
    if mode == 'blink' and not 0 <= n < 4:
        return {'ok': False, 'error': '閃爍群組超出範圍'}

    with matrix_lock:
        if mode == 'state':
            return {'ok': not matrix_fault, 'revision': revision, 'mode': mode, 'error': matrix_fault}
        if mode == 'stop_blink' and token != revision:
            return {'ok': False, 'error': '矩陣已由另一項操作接管'}
        if (mode in ('locate_dim', 'batch_compare', 'rect_off', 'rect_fault') or (mode in ('rect_on', 'off') and token)) and token != revision:
            return {'ok': False, 'error': '量測前矩陣已由另一項操作改變'}

        bits = [int(mode in ('on', 'locate_dim', 'random', 'pattern', 'batch_ref', 'rect_on'))] * N
        if mode == 'random':
            for i in random.sample(range(N), n):
                bits[i] = 0
        elif mode == 'pattern':
            for i in PATTERN_DARK:
                bits[i] = 0
        elif mode == 'single':
            bits[n] = 1
        elif mode in ('batch', 'batch_compare'):
            bits = batch_pattern(n)
        elif mode == 'rect_off':
            bits = rectangle_pattern(REGIONS[n])
        elif mode == 'rect_fault':
            inside = [i for i, bit in enumerate(rectangle_pattern(REGIONS[n])) if bit == 0]
            bits = [1] * N
            # A fresh reference revision seeds each trial. Re-use only for its optical retry.
            for i in random.Random(trial or token).sample(inside, count):
                bits[i] = 0
        elif mode in ('shade', 'blink', 'stop_blink'):
            bits = [1] * N

        # Invalidate pending camera captures even if this RPC times out after the MCU draws.
        revision = uuid4().hex
        matrix_fault = ''
        try:
            if mode == 'locate_dim':
                acknowledged = Bridge.call('set_locate_brightness', 4)
            elif mode == 'shade':
                acknowledged = Bridge.call('set_matrix_shades', n)
            else:
                brightness = 7
                if mode in ('rect_on', 'rect_off', 'rect_fault'):
                    brightness = level
                elif mode in ('batch_ref', 'batch_compare'):
                    brightness = 4
                acknowledged = write_matrix(bits, brightness)
            if acknowledged is not True:
                return {'ok': False, 'error': f'MCU 回覆異常：{acknowledged!r}'}
        except Exception as exc:
            return {'ok': False, 'error': f'Bridge 控制失敗：{exc}'}
        if mode == 'blink':
            Thread(target=blink_matrix, args=(revision, n), daemon=True).start()
        result = {'ok': True, 'bits': bits, 'mode': mode, 'revision': revision}
        if mode in ('rect_on', 'rect_off', 'rect_fault'):
            result['level'] = level
        if mode == 'rect_on':
            result['regions'] = REGIONS
        return result


def show_status(state: str):
    color = STATUS_COLORS.get(state)
    if color is None:
        return {'ok': False}
    if Leds is None:
        return {'ok': False}
    try:
        result = Leds.set_led1_color(*color)
    except (OSError, RuntimeError, AttributeError, TypeError, ValueError):
        return {'ok': False}
    return {'ok': result is not False}


def restore_rgb2():
    global rgb2_snapshot, rgb2_timer
    if rgb2_timer is not None:
        rgb2_timer.cancel()
        rgb2_timer = None
    if rgb2_snapshot is None:
        return
    remaining = []
    for directory, value in rgb2_snapshot:
        try:
            if '[none]' in (directory / 'trigger').read_text():
                (directory / 'brightness').write_text(value)
        except OSError:
            remaining.append((directory, value))
    rgb2_snapshot = remaining or None
    if remaining:
        raise OSError('RGB 2 有通道未能復原')


def expire_rgb2(lease):
    with matrix_lock:
        if rgb2_timer is lease:
            try:
                restore_rgb2()
            except OSError as exc:
                print(exc)


@register
def restore_rgb2_at_exit():
    with matrix_lock:
        try:
            restore_rgb2()
        except OSError as exc:
            print(exc)


def set_rgb2(color):
    global rgb2_snapshot, rgb2_timer
    if color == -1:
        restore_rgb2()
        return
    if rgb2_snapshot is None:
        base = Path('/sys/class/leds')
        snapshot = []
        for aliases in RGB2_NAMES:
            directory = next((base / name for name in aliases if (base / name).is_dir()), None)
            if directory is None or '[none]' not in (directory / 'trigger').read_text():
                raise OSError('RGB 2 由系統燈號管理，或無法確認控制權')
            snapshot.append((directory, (directory / 'brightness').read_text()))
        rgb2_snapshot = snapshot
    try:
        for channel, (directory, _) in enumerate(rgb2_snapshot, start=1):
            if '[none]' not in (directory / 'trigger').read_text():
                raise OSError('RGB 2 已交還系統控制')
            (directory / 'brightness').write_text('1' if color == channel else '0')
    except OSError:
        restore_rgb2()
        raise
    # Renew while a test is running; restore the system LEDs after inactivity.
    if rgb2_timer is not None:
        rgb2_timer.cancel()
    lease = Timer(20, lambda: expire_rgb2(lease))
    lease.daemon = True
    rgb2_timer = lease
    lease.start()


def rgb(led: int, color: int):
    if led not in (1, 2, 3, 4) or color not in (-1, 0, 1, 2, 3) or (color == -1 and led != 2):
        return {'ok': False, 'error': 'RGB 檢測參數無效'}
    try:
        with matrix_lock:
            if led == 1:
                if Leds is None or Leds.set_led1_color(*(int(color == c) for c in (1, 2, 3))) is False:
                    raise RuntimeError('無法控制 RGB 1')
            elif led == 2:
                set_rgb2(color)
            elif Bridge.call('set_aoi_rgb', led, color) is not True:
                raise RuntimeError('MCU 未確認 RGB 指令')
    except Exception as exc:
        return {'ok': False, 'error': str(exc)}
    return {'ok': True}


ui.expose_api('GET', '/matrix', display)
ui.expose_api('POST', '/indicator', show_status)
ui.expose_api('POST', '/rgb', rgb)
App.run()
