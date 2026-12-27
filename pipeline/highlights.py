"""The highlighted stretches of a caption text, as ranges (from, to) of its characters: joining them, taking one
out, and moving them along when the text changes. Pure functions; captions.highlights of edit.json holds the result.

A normalised list is what the review page writes: in order, no two of them overlap or touch, and each starts and ends
with a character that shows (captions.shown_chars): the spaces, separators and Markdown marks at its ends are left
out, those inside it stay.
"""

from difflib import SequenceMatcher

from pipeline.captions import shown_chars

Range = tuple[int, int]


def _stretches(chars: set[int]) -> list[Range]:
    """`chars` as the runs of neighbours in it."""
    found: list[Range] = []
    for i in sorted(chars):
        if found and found[-1][1] == i:
            found[-1] = (found[-1][0], i + 1)
        else:
            found.append((i, i + 1))
    return found


def _trimmed(text: str, chars: set[int]) -> list[Range]:
    shown = shown_chars(text)
    held = [[i for i in range(lo, hi) if i in shown] for lo, hi in _stretches(chars)]
    return [(inside[0], inside[-1] + 1) for inside in held if inside]


def _chars(ranges: list[Range]) -> set[int]:
    return {i for lo, hi in ranges for i in range(lo, hi)}


def normalised(text: str, ranges: list[Range]) -> list[Range]:
    """`ranges` of `text` as a normalised list (see the module text)."""
    return _trimmed(text, _chars(ranges))


def without(text: str, ranges: list[Range], gone: Range) -> list[Range]:
    """`ranges` of `text` less the characters of `gone`, normalised."""
    return _trimmed(text, _chars(ranges) - set(range(*gone)))


def moved(old: str, new: str, ranges: list[Range]) -> tuple[list[Range], list[str]]:
    """(`ranges` of the text `old` as ranges of the text `new` that takes its place, normalised; the texts of those
    that are lost). The two are compared character by character: a range stays on its characters when all of them are
    kept and still stand next to each other. One that does not is looked for in what is new in `new` (a word taken
    out here and typed there) and found when its text is there exactly once; a word that was there before and was not
    highlighted never becomes so."""
    place: dict[int, int] = {}  # a kept character of old -> its index in new
    for block in SequenceMatcher(None, old, new, autojunk=False).get_matching_blocks():
        place.update((block.a + k, block.b + k) for k in range(block.size))
    typed = set(range(len(new))) - set(place.values())
    kept: list[Range] = []
    lost: list[str] = []
    for lo, hi in ranges:
        size, text = hi - lo, old[lo:hi]
        start = place.get(lo)
        if start is not None and all(place.get(lo + k) == start + k for k in range(size)):
            kept.append((start, start + size))
            continue
        again = [i for i in range(len(new) - size + 1)
                 if new[i:i + size] == text and typed.issuperset(range(i, i + size))]
        if len(again) == 1:
            kept.append((again[0], again[0] + size))
        else:
            lost.append(text)
    return normalised(new, kept), lost
