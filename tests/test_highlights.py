"""Tests for pipeline.highlights: joining, trimming and moving the highlighted stretches of a caption text."""

import pytest

from pipeline.highlights import moved, normalised, without

BRIGHT = "其實把亮度調低，一天可以多撐兩小時。"


def words(text, ranges):
    return [text[lo:hi] for lo, hi in ranges]


@pytest.mark.parametrize("ranges, expected", [
    ([(14, 17), (0, 2)], ["其實", "兩小時"]),               # sorted
    ([(0, 3), (2, 5)], ["其實把亮度"]),                     # they overlap
    ([(0, 2), (2, 5)], ["其實把亮度"]),                     # they touch
    ([(5, 8)], ["調低"]),                                   # the comma at the end goes
    ([(7, 10)], ["一天"]),                                  # and at the start
    ([(5, 10)], ["調低，一天"]),                            # and stays inside
    ([(7, 8)], []),
    ([(5, 7), (7, 8), (8, 10)], ["調低，一天"]),
    ([], []),
])
def test_normalised(ranges, expected):
    assert words(BRIGHT, normalised(BRIGHT, ranges)) == expected


def test_normalised_takes_spaces_and_markdown_marks_off_the_ends():
    text = "讀完 **20 本** 了"
    assert words(text, normalised(text, [(2, 11)])) == ["20 本"]


def test_without_takes_out_the_middle_and_leaves_both_sides():
    assert words(BRIGHT, without(BRIGHT, [(0, 7)], (2, 5))) == ["其實", "調低"]


def test_without_takes_out_what_it_covers_and_leaves_the_others():
    assert words(BRIGHT, without(BRIGHT, [(0, 2), (14, 17)], (13, 18))) == ["其實"]
    assert without(BRIGHT, [(0, 2)], (0, 2)) == []


@pytest.mark.parametrize("old, new, marked, kept, lost", [
    ("多撐兩小時", "一天多撐兩小時", ["兩小時"], [(4, 7)], []),                  # shifted by an insertion
    ("多撐兩小時", "多撐三小時", ["兩小時"], [], ["兩小時"]),                    # a character replaced
    ("多撐兩小時", "多撐兩個小時", ["兩小時"], [], ["兩小時"]),                  # something typed inside it
    ("多撐兩小時", "多撐", ["兩小時"], [], ["兩小時"]),
    ("多撐兩小時", "多撐兩小時", ["多撐", "小時"], [(0, 2), (3, 5)], []),
    ("亮度很重要", "重要的是亮度", ["亮度"], [(4, 6)], []),                      # moved to the other end
])
def test_moved(old, new, marked, kept, lost):
    ranges = [(old.index(word), old.index(word) + len(word)) for word in marked]
    assert moved(old, new, ranges) == (kept, lost)


def test_moved_follows_the_marked_one_of_two_equal_words():
    old = "早起的人睡得早"
    assert moved(old, "起的人睡得早", [(6, 7)]) == ([(5, 6)], [])


def test_moved_never_marks_the_other_of_two_equal_words():
    old = "早起的人睡得早"
    assert moved(old, "早起的人睡得", [(6, 7)]) == ([], ["早"])


def test_moved_joins_what_comes_to_touch():
    assert moved("亮度和螢幕", "亮度螢幕", [(0, 2), (3, 5)]) == ([(0, 4)], [])
