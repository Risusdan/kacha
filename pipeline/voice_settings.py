"""The voice settings of a reel (`voice` in edit.json): what can be set, the words the user reads for it, and the
settings an edit asks for.

The user sets the voice in steps on the review page, because every recording differs: a phone in a room and a
microphone near the mouth need different treatment. Every item and the whole object may be left out of edit.json, and
what is left out has its default. pipeline.voice holds what each option does to the sound.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Item:
    """One setting: its key in edit.json, its name and the note under it on the review page, and its options in
    order, each as (value in edit.json, name)."""

    key: str
    label: str
    hint: str
    options: tuple[tuple[str, str], ...]


ITEMS = (
    Item("denoise", "去雜音", "專業麥克風可以關掉", (("off", "關"), ("light", "輕"), ("mid", "中"))),
    Item("even", "拉近大小聲", "小聲的字變清楚，停頓的雜音也會大一點", (("off", "關"), ("mid", "中"))),
    Item("clarity", "清晰度", "聽起來悶的時候用，太多會刺耳", (("off", "原本"), ("some", "加一點"), ("more", "多一點"))),
    Item("loudness", "音量", "Instagram 可能會自己調整音量，這裡調大不一定有差", (("standard", "標準"), ("louder", "更大"))),
)
# Chosen by the user by ear: the denoise on 2026-11-14, the evening out and the clarity on 2026-12-27.
DEFAULTS = {"denoise": "mid", "even": "mid", "clarity": "some", "loudness": "standard"}
DEFAULT_TEXT = "預設"  # what voice_text says when nothing differs from DEFAULTS


def voice_settings(edit: dict) -> dict[str, str]:
    """The settings `edit` asks for, one value for every item: DEFAULTS where it says nothing. A malformed value gives
    the default too: validation reports it, and this must not raise on it."""
    voice = edit.get("voice") if isinstance(edit, dict) else None
    given = voice if isinstance(voice, dict) else {}
    return {item.key: given[item.key] if given.get(item.key) in [value for value, _ in item.options]
            else DEFAULTS[item.key] for item in ITEMS}


def voice_text(settings: dict[str, str]) -> str:
    """`settings` in words: the items that differ from DEFAULTS, each with its option ("拉近大小聲 中、清晰度 加一點"),
    or DEFAULT_TEXT."""
    changed = [f"{item.label} {dict(item.options)[settings[item.key]]}" for item in ITEMS
               if settings[item.key] != DEFAULTS[item.key]]
    return "、".join(changed) or DEFAULT_TEXT
