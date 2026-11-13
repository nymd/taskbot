"""Unit tests for desktop/humaninput.py."""

import os
import random
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import humaninput


def move_segments(args):
    """(coords, sleeps) parsed out of a chained move argument list."""
    coords = []
    sleeps = []
    i = 0
    while i < len(args):
        if args[i] == 'mousemove':
            if args[i + 1] == '--sync':
                coords.append((int(args[i + 2]), int(args[i + 3])))
                i += 4
            else:
                coords.append((int(args[i + 1]), int(args[i + 2])))
                i += 3
        elif args[i] == 'sleep':
            sleeps.append(float(args[i + 1]))
            i += 2
        else:
            raise AssertionError(f'unexpected token {args[i]!r}')
    return coords, sleeps


class EnabledTest(unittest.TestCase):
    def test_default_on(self):
        self.assertTrue(humaninput.enabled({}))

    def test_disabling_values(self):
        for value in ('0', 'false', 'off', 'no', 'FALSE', 'Off', ' NO '):
            self.assertFalse(humaninput.enabled({'GROKBOT_HUMAN_INPUT': value}))

    def test_other_values_stay_on(self):
        for value in ('1', 'true', 'on', 'yes', 'maybe'):
            self.assertTrue(humaninput.enabled({'GROKBOT_HUMAN_INPUT': value}))


class DisabledTest(unittest.TestCase):
    def test_plain_moves(self):
        h = humaninput.Humanizer(rng=random.Random(1), enabled=False)
        h.remember('s', 0, 0)
        self.assertEqual(h.move_args('s', 100, 100), ['mousemove', '--sync', '100', '100'])

    def test_plain_clicks(self):
        h = humaninput.Humanizer(rng=random.Random(1), enabled=False)
        self.assertEqual(h.click_args(['click', '1'], False), ['click', '1'])

    def test_plain_typing(self):
        h = humaninput.Humanizer(rng=random.Random(1), enabled=False)
        self.assertEqual(h.type_args('hello world'), ['type', '--delay', '12', '--', 'hello world'])


class MoveArgsTest(unittest.TestCase):
    def test_first_move_is_plain(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        self.assertEqual(h.move_args('s', 100, 100), ['mousemove', '--sync', '100', '100'])

    def test_second_move_is_chained_path(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        h.remember('s', 100, 100)
        args = h.move_args('s', 400, 350)
        self.assertEqual(args[0], 'mousemove')
        coords, sleeps = move_segments(args)
        self.assertGreaterEqual(len(coords), 4)
        self.assertLessEqual(len(coords), 12)
        self.assertEqual(args[-4:], ['mousemove', '--sync', '400', '350'])
        self.assertEqual(coords[-1], (400, 350))
        self.assertLessEqual(sum(sleeps), 0.12)
        min_x, max_x = 100, 400
        min_y, max_y = 100, 350
        for px, py in coords:
            self.assertGreaterEqual(px, min_x - 30)
            self.assertLessEqual(px, max_x + 30)
            self.assertGreaterEqual(py, min_y - 30)
            self.assertLessEqual(py, max_y + 30)

    def test_position_is_remembered(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        h.move_args('s', 100, 100)
        args = h.move_args('s', 400, 350)
        self.assertIn('sleep', args)

    def test_short_move_is_plain(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        h.remember('s', 100, 100)
        self.assertEqual(h.move_args('s', 105, 101), ['mousemove', '--sync', '105', '101'])

    def test_same_seed_same_path(self):
        a = humaninput.Humanizer(rng=random.Random(7))
        b = humaninput.Humanizer(rng=random.Random(7))
        for h in (a, b):
            h.move_args('s', 100, 100)
        self.assertEqual(a.move_args('s', 400, 350), b.move_args('s', 400, 350))


class ClickArgsTest(unittest.TestCase):
    def test_single_left(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        args = h.click_args(['click', '1'], False)
        self.assertEqual(args[:1], ['mousedown'])
        self.assertEqual(args[1], '1')
        self.assertEqual(args[2], 'sleep')
        self.assertEqual(args[4], 'mouseup')
        self.assertEqual(args[5], '1')
        self.assertEqual(len(args), 6)
        hold = float(args[3])
        self.assertGreaterEqual(hold, 0.035)
        self.assertLessEqual(hold, 0.085)

    def test_double_unchanged(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        args = h.click_args(['click', '--repeat', '2', '--delay', '80', '1'], True)
        self.assertEqual(args, ['click', '--repeat', '2', '--delay', '80', '1'])

    def test_right(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        args = h.click_args(['click', '3'], False)
        self.assertEqual(args[0], 'mousedown')
        self.assertEqual(args[1], '3')
        self.assertEqual(args[4], 'mouseup')
        self.assertEqual(args[5], '3')


class TypeArgsTest(unittest.TestCase):
    @staticmethod
    def pieces(args):
        pieces = []
        for i, token in enumerate(args):
            if token == '--':
                pieces.append(args[i + 1])
        return pieces

    @staticmethod
    def delays(args):
        return [int(args[i + 1]) for i, token in enumerate(args) if token == '--delay']

    def test_hello_world(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        args = h.type_args('hello world')
        self.assertEqual(args[0], 'type')
        self.assertNotIn(args[1:2], (['sleep'],))
        text = ''.join(self.pieces(args))
        self.assertEqual(text, 'hello world')
        pieces = self.pieces(args)
        for piece in pieces[:-1]:
            self.assertGreaterEqual(len(piece), 3)
            self.assertLessEqual(len(piece), 9)
        self.assertLessEqual(len(pieces[-1]), 9)
        self.assertGreaterEqual(len(pieces[-1]), 1)
        for delay in self.delays(args):
            self.assertGreaterEqual(delay, 8)
            self.assertLessEqual(delay, 18)
        sleeps = [float(args[i + 1]) for i, token in enumerate(args) if token == 'sleep']
        for sleep in sleeps:
            self.assertGreaterEqual(sleep, 0.005)
            self.assertLessEqual(sleep, 0.03)

    def test_every_type_takes_args_1(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        args = h.type_args('hello world, hello world!')
        self.assertGreater(args.count('type'), 1)
        for i, token in enumerate(args):
            if token == 'type':
                self.assertEqual(args[i + 1], '--delay')
                self.assertEqual(args[i + 3], '--args')
                self.assertEqual(args[i + 4], '1')
                self.assertEqual(args[i + 5], '--')
        self.assertEqual(''.join(self.pieces(args)), 'hello world, hello world!')

    def test_long_text_is_plain(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        text = 'a' * 500
        self.assertEqual(h.type_args(text), ['type', '--delay', '12', '--', text])

    def test_leading_dash_keeps_separator(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        args = h.type_args('-abcde')
        for i, token in enumerate(args):
            if token == '--':
                self.assertNotEqual(args[i + 1][0], '')
        self.assertIn('--', args)
        self.assertEqual(''.join(self.pieces(args)), '-abcde')

    def test_empty_text_is_plain(self):
        h = humaninput.Humanizer(rng=random.Random(1))
        self.assertEqual(h.type_args(''), ['type', '--delay', '12', '--', ''])

    def test_same_seed_same_chunks(self):
        a = humaninput.Humanizer(rng=random.Random(3))
        b = humaninput.Humanizer(rng=random.Random(3))
        self.assertEqual(a.type_args('hello world, hello world!'), b.type_args('hello world, hello world!'))


if __name__ == '__main__':
    unittest.main()
