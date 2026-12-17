"""Exercise WebUI handlers with no camera, network, or attached board."""

from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


class ControllerTests(unittest.TestCase):
    def setUp(self):
        routes = {}
        ui = SimpleNamespace(expose_api=lambda method, path, fn: routes.update({(method, path): fn}))
        self.bridge = Mock(return_value=True)
        modules = {
            "arduino": SimpleNamespace(),
            "arduino.app_bricks": SimpleNamespace(),
            "arduino.app_bricks.web_ui": SimpleNamespace(WebUI=lambda: ui),
            "arduino.app_utils": SimpleNamespace(
                App=SimpleNamespace(run=lambda: None),
                Bridge=SimpleNamespace(call=self.bridge),
                Leds=None,
            ),
        }
        source = Path(__file__).resolve().parents[1] / "python" / "main.py"
        with patch.dict(sys.modules, modules):
            runpy.run_path(str(source))
        self.display = routes["GET", "/matrix"]
        self.rgb = routes["POST", "/rgb"]

    def test_block_coverage_and_bit_order(self):
        covered = set()
        for i in range(9):
            start = self.display("rect_on", level=7)
            dark = self.display("rect_off", n=i, token=start["revision"], level=7)
            self.assertTrue(dark["ok"])
            method, *words = self.bridge.call_args.args
            self.assertEqual(method, "set_matrix")
            self.assertEqual(len(words), 4)
            self.assertTrue(all(0 <= w < 2**26 for w in words))
            bits = [(w >> k) & 1 for w in words for k in range(26)]
            self.assertEqual(bits, dark["bits"])
            sites = {j for j, bit in enumerate(bits) if not bit}
            row, col = divmod(i, 3)
            expected = {13 * y + x for y in range(row * 3, min(8, row * 3 + 3))
                        for x in range(col * 5, min(13, col * 5 + 5))}
            self.assertEqual(sites, expected)
            self.assertTrue(covered.isdisjoint(sites))
            covered.update(sites)
        self.assertEqual(covered, set(range(104)))

    def test_simulation_count_and_retry(self):
        for region in range(9):
            for count in (0, 4, 5):
                start = self.display("rect_on")
                seed = start["revision"]
                first = self.display("rect_fault", n=region, token=seed, count=count)
                self.assertEqual(first["bits"].count(0), count)
                row, col = divmod(region, 3)
                for i, bit in enumerate(first["bits"]):
                    if not bit:
                        self.assertEqual(((i // 13) // 3, (i % 13) // 5), (row, col))
                second = self.display("rect_on")
                retry = self.display("rect_fault", n=region, token=second["revision"],
                                     count=count, trial=seed)
                self.assertEqual(first["bits"], retry["bits"])

    def test_stale_or_invalid_command_never_draws(self):
        old = self.display("rect_on")["revision"]
        self.display("off")
        self.bridge.reset_mock()
        self.assertFalse(self.display("rect_fault", n=0, count=5, token=old)["ok"])
        self.assertFalse(self.display("rect_fault", n=0, count=3)["ok"])
        self.assertFalse(self.display("single", n=104)["ok"])
        self.bridge.assert_not_called()

    def test_hardware_error_and_rgb_routing(self):
        self.bridge.return_value = False
        self.assertFalse(self.display("on")["ok"])
        self.bridge.return_value = True
        self.assertTrue(self.rgb(3, 2)["ok"])
        self.bridge.assert_called_with("set_aoi_rgb", 3, 2)
        self.assertFalse(self.rgb(5, 1)["ok"])


if __name__ == "__main__":
    unittest.main()
