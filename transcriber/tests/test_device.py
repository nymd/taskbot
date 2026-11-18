import unittest
from types import SimpleNamespace

from app.device import pick_device


def runner(stdout, returncode=0):
    def _run(cmd, **kwargs):
        return SimpleNamespace(returncode=returncode, stdout=stdout, stderr="")

    return _run


def never_called(*args, **kwargs):
    raise AssertionError("runner must not be called")


class PickDeviceTest(unittest.TestCase):
    def test_picks_gpu_with_most_free_above_min(self):
        self.assertEqual(pick_device("auto", 7000, run=runner("0, 2300\n1, 9000\n")), "cuda:1")

    def test_all_below_min_is_cpu(self):
        self.assertEqual(pick_device("auto", 7000, run=runner("0, 2300\n1, 6999\n")), "cpu")

    def test_missing_binary_is_cpu(self):
        def missing(*args, **kwargs):
            raise FileNotFoundError("nvidia-smi")

        self.assertEqual(pick_device("auto", 7000, run=missing), "cpu")

    def test_garbage_output_is_cpu(self):
        self.assertEqual(pick_device("auto", 7000, run=runner("no gpu here\n")), "cpu")
        self.assertEqual(pick_device("auto", 7000, run=runner("0, lots\n")), "cpu")
        self.assertEqual(pick_device("auto", 7000, run=runner("", returncode=1)), "cpu")

    def test_empty_output_is_cpu(self):
        self.assertEqual(pick_device("auto", 7000, run=runner("")), "cpu")

    def test_explicit_settings_pass_through(self):
        self.assertEqual(pick_device("cpu", 7000, run=never_called), "cpu")
        self.assertEqual(pick_device("cuda:0", 7000, run=never_called), "cuda:0")


if __name__ == "__main__":
    unittest.main()
