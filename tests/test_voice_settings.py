"""The voice settings of edit.json (pipeline.voice_settings): their options, defaults and the words for them."""

import pytest

from pipeline.voice_settings import DEFAULTS, ITEMS, voice_settings, voice_text


def test_the_defaults_are_what_the_user_chose_by_ear():
    assert DEFAULTS == {"denoise": "mid", "even": "mid", "clarity": "some", "loudness": "standard"}


def test_the_items_and_their_options_in_order():
    assert [(item.key, item.label, item.options) for item in ITEMS] == [
        ("denoise", "去雜音", (("off", "關"), ("light", "輕"), ("mid", "中"))),
        ("even", "拉近大小聲", (("off", "關"), ("mid", "中"))),
        ("clarity", "清晰度", (("off", "原本"), ("some", "加一點"), ("more", "多一點"))),
        ("loudness", "音量", (("standard", "標準"), ("louder", "更大"))),
    ]
    assert [item.hint for item in ITEMS] == [
        "專業麥克風可以關掉",
        "小聲的字變清楚，停頓的雜音也會大一點",
        "聽起來悶的時候用，太多會刺耳",
        "Instagram 可能會自己調整音量，這裡調大不一定有差",
    ]


def test_every_item_has_a_default_among_its_options():
    assert list(DEFAULTS) == [item.key for item in ITEMS]
    for item in ITEMS:
        assert DEFAULTS[item.key] in [value for value, _ in item.options]


ALL_FOUR = {"denoise": "off", "even": "off", "clarity": "more", "loudness": "louder"}


@pytest.mark.parametrize(("edit", "settings"), [
    ({}, DEFAULTS),
    ({"voice": {}}, DEFAULTS),
    ({"voice": {"even": "off"}}, DEFAULTS | {"even": "off"}),
    ({"voice": ALL_FOUR}, ALL_FOUR),
    ({"voice": ["mid"]}, DEFAULTS),
    ({"voice": {"even": "strong", "clarity": "more"}}, DEFAULTS | {"clarity": "more"}),
    ({"voice": {"even": ["mid"], "bass": "mid"}}, DEFAULTS),
    ([], DEFAULTS),
], ids=["none", "empty", "one", "all", "list", "unknown-value", "wrong-type", "no-object"])
def test_voice_settings_fills_in_the_defaults_and_never_raises(edit, settings):
    assert voice_settings(edit) == settings


def test_voice_settings_hands_out_a_copy():
    voice_settings({})["even"] = "off"
    assert voice_settings({})["even"] == "mid"


@pytest.mark.parametrize(("voice", "text"), [
    ({}, "預設"),
    ({"clarity": "some"}, "預設"),
    ({"denoise": "off"}, "去雜音 關"),
    ({"clarity": "more", "even": "off"}, "拉近大小聲 關、清晰度 多一點"),
])
def test_voice_text_names_what_differs_from_the_defaults(voice, text):
    assert voice_text(voice_settings({"voice": voice})) == text
