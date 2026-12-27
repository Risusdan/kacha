"""The review video with the treated voice (pipeline.review_voice): work/review-voice/<id>.mp4, the picture of
work/review.mp4 with the sound of the whole source as the voice settings treat it.

The project is a copy of edited_template, whose clip has the Meijia fixture speech as its sound; its review video is
made with real ffmpeg for the tests that listen to the result (`stage`)."""

import hashlib
import os
import subprocess
import threading
import time
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from helpers import copy_template, loudness, segments_of

import pipeline.review_voice as review_voice
from pipeline.errors import PipelineError
from pipeline.media import ffmpeg_bin, probe, run_ffmpeg
from pipeline.punch import Shot
from pipeline.render import _make_voice, _Plan, build_ffmpeg_args, cut_audio
from pipeline.review_video import make_review_video, review_video_path
from pipeline.review_voice import make_sound, remove_leftovers, sound_id, sound_path
from pipeline.voice_settings import DEFAULTS

UNEVEN = DEFAULTS | {"even": "off"}
CLEARER = DEFAULTS | {"clarity": "more"}


@pytest.fixture
def stage(tmp_path, edited_template):
    """The project with its review video, and no treated sound yet."""
    p = copy_template(edited_template, tmp_path)
    make_review_video(p)
    return p


@pytest.fixture
def bare(tmp_path, edited_template):
    """The same with a few bytes for the review video: for the tests whose steps are stand-ins."""
    p = copy_template(edited_template, tmp_path)
    review_video_path(p).write_bytes(b"review")
    return p


def folder(p) -> Path:
    return p.work / "review-voice"


def names(p) -> list[str]:
    return sorted(path.name for path in folder(p).iterdir()) if folder(p).is_dir() else []


def video_hash(path: Path) -> str:
    """The sha256 of the video packets of `path`, without decoding them."""
    done = subprocess.run([ffmpeg_bin(), "-v", "error", "-i", str(path), "-map", "0:v", "-c", "copy", "-f", "h264",
                           "-"], capture_output=True, check=True)
    return hashlib.sha256(done.stdout).hexdigest()


def stand_in_steps(monkeypatch):
    """Stand-ins for the three steps of make_sound that write a few bytes at once; returns the list of their names as
    they are called."""
    seen = []

    def shape(src, out, settings, log):
        seen.append("shape")
        out.write_bytes(b"shaped")

    def level(src, out, settings, log):
        seen.append("level")
        out.write_bytes(b"levelled")

    def join(args, log, cwd=None):
        seen.append("join")
        Path(args[-1]).write_bytes(b"joined")

    monkeypatch.setattr(review_voice, "shape_voice", shape)
    monkeypatch.setattr(review_voice, "level_voice", level)
    monkeypatch.setattr(review_voice, "run_ffmpeg", join)
    return seen


# ---- the id -------------------------------------------------------------------------------------


def test_the_id_follows_the_settings_and_the_two_files(bare, monkeypatch):
    first = sound_id(bare, DEFAULTS)
    assert len(first) == 16 and set(first) <= set("0123456789abcdef")
    assert sound_id(bare, dict(reversed(DEFAULTS.items()))) == first  # nothing changed: neither does the id
    ids = {first, sound_id(bare, UNEVEN), sound_id(bare, CLEARER)}
    for path in (bare.work / "audio48k.wav", review_video_path(bare)):
        stat = path.stat()
        os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1000))
        ids.add(sound_id(bare, DEFAULTS))
    monkeypatch.setattr("pipeline.voice.VOICE_VERSION", 99)
    ids.add(sound_id(bare, DEFAULTS))
    assert len(ids) == 6
    assert sound_path(bare, first) == folder(bare) / f"{first}.mp4"


def test_the_id_of_a_project_without_its_sound_is_an_error(bare):
    (bare.work / "audio48k.wav").unlink()
    with pytest.raises(PipelineError, match="cannot read .*audio48k.wav"):
        sound_id(bare, DEFAULTS)


# ---- the file -----------------------------------------------------------------------------------


def test_the_sound_is_treated_and_the_picture_is_the_review_video_s(stage):
    path = make_sound(stage, UNEVEN)
    assert path == sound_path(stage, sound_id(stage, UNEVEN)) and names(stage) == [path.name]
    review = review_video_path(stage)
    assert video_hash(path) == video_hash(review)
    assert probe(path).duration_s == pytest.approx(probe(review).duration_s, abs=1 / 30)
    assert loudness(path)[0] == pytest.approx(-14.0, abs=0.6)  # 0.5 LU, and what the encoder and the display round
    assert loudness(review)[0] < -20  # the review video keeps the sound as it was recorded


def test_the_page_and_the_reel_have_the_same_sound(stage):
    """The 400 ms levels of the kept stretches: apart from one offset (each is levelled on its own, within 0.5 LU),
    the sound of the page is that of the reel."""
    work = stage.work / "render"
    work.mkdir()
    for settings in (DEFAULTS, {"denoise": "mid", "even": "off", "clarity": "off", "loudness": "standard"}):
        plan = _Plan(stage)
        plan.edit["voice"] = settings
        _make_voice(stage, plan, work)
        page, kept = work / "page.wav", work / "kept.wav"
        run_ffmpeg(["-y", "-i", str(make_sound(stage, settings)), "-vn", "-c:a", "pcm_f32le", str(page)],
                   work / "page.log")
        cut_audio(page, segments_of(stage), kept, subtype="FLOAT")
        levels = []
        for path in (kept, work / "voice.wav"):
            data, rate = sf.read(str(path), dtype="float64", always_2d=True)
            size = rate * 2 // 5
            windows = data[:len(data) // size * size].mean(axis=1).reshape(-1, size)
            levels.append(10 * np.log10((windows ** 2).mean(axis=1) + 1e-12))
        of_page, of_reel = levels
        assert len(of_page) == len(of_reel)
        difference = (of_page - of_reel)[of_reel > -45]
        assert len(difference) > 10 and abs(difference.mean()) <= 1.0
        assert np.abs(difference - difference.mean()).max() <= 0.5


def test_the_page_encodes_the_sound_as_the_reel_does(bare):
    """The user judges the voice by the page's sound, and other options of the encoder add peaks the reel has not."""
    page = review_voice._join_args(Path("p.mp4"), Path("v.wav"), Path("o.mp4"))
    reel = build_ffmpeg_args(Path("v.mov"), Path("c.wav"), [Shot(0.0, 1.0, "s01", 1, 0.5, 0.5)], (0, 0, 1080, 1920),
                             bare.work / "o.mp4", bare.work / "f.txt")

    def encoder(args):
        given = args[args.index("-c:a"):args.index("-movflags")]
        return sorted(zip(given[::2], given[1::2]))

    assert encoder(page) == encoder(reel)


def test_a_sound_that_is_there_is_not_made_again(bare, monkeypatch):
    seen = stand_in_steps(monkeypatch)
    path = make_sound(bare, DEFAULTS)
    assert seen == ["shape", "level", "join"]
    os.utime(path, (1, 1))
    assert make_sound(bare, DEFAULTS) == path and len(seen) == 3
    assert path.stat().st_mtime > 1_000_000  # it counts as the newest again


def test_only_the_last_two_sounds_are_kept(bare, monkeypatch):
    stand_in_steps(monkeypatch)
    folder(bare).mkdir()
    (folder(bare) / "note.txt").write_text("mine")
    (folder(bare) / "holiday.mp4").write_text("mine")
    first, second = make_sound(bare, DEFAULTS), make_sound(bare, UNEVEN)
    os.utime(first, (100, 100))
    os.utime(second, (200, 200))
    third = make_sound(bare, CLEARER)
    assert names(bare) == sorted([second.name, third.name, "holiday.mp4", "note.txt"])
    make_sound(bare, UNEVEN)  # used again, so it is newer than the third
    os.utime(third, (300, 300))
    fourth = make_sound(bare, DEFAULTS)
    assert names(bare) == sorted([second.name, fourth.name, "holiday.mp4", "note.txt"])


def test_what_a_killed_run_left_goes_once_it_is_old(bare, monkeypatch):
    """A process that is killed cannot take its half files away. A young one may be of a server that is still at it."""
    stand_in_steps(monkeypatch)
    folder(bare).mkdir()
    ends = ("shaped.wav", "voice.wav", "part.mp4", "log")
    old, young = "0123456789abcdef.00112233445566aa", "0123456789abcdef.00112233445566bb"
    mine = ["holiday.shaped.wav", "0123456789abcdef.shaped.wav", f"{old}.wav", "note.log"]
    for name in [*mine, *(f"{stem}.{end}" for stem in (old, young) for end in ends)]:
        (folder(bare) / name).write_bytes(b"half")
        if not name.startswith(young):
            os.utime(folder(bare) / name, (time.time() - review_voice.LEFTOVER_AGE_S - 60,) * 2)
    remove_leftovers(bare)
    assert names(bare) == sorted([*mine, *(f"{young}.{end}" for end in ends)])
    for end in ends:
        os.utime(folder(bare) / f"{young}.{end}", (1, 1))
    made = make_sound(bare, DEFAULTS)  # making a sound clears them too
    assert names(bare) == sorted([*mine, made.name])


def test_there_may_be_no_folder_to_clear(bare):
    remove_leftovers(bare)
    assert not folder(bare).exists()


# ---- given up and failed ------------------------------------------------------------------------


@pytest.mark.parametrize("asked", [1, 2, 3])
def test_a_sound_that_is_no_longer_wanted_is_given_up(bare, monkeypatch, asked):
    seen = stand_in_steps(monkeypatch)
    answers = iter([True] * (asked - 1) + [False])
    assert make_sound(bare, DEFAULTS, wanted=lambda: next(answers)) is None
    assert seen == ["shape", "level", "join"][:asked - 1] and names(bare) == []


def test_a_sound_whose_source_changed_meanwhile_is_not_kept(bare, monkeypatch):
    seen = stand_in_steps(monkeypatch)
    audio = bare.work / "audio48k.wav"
    assert make_sound(bare, DEFAULTS, wanted=lambda: os.utime(audio, (1, 1 + len(seen))) is None) is None
    assert names(bare) == []


@pytest.mark.parametrize("step", ["shape_voice", "level_voice", "run_ffmpeg"])
def test_a_step_that_fails_leaves_the_earlier_sound_and_no_half_file(bare, monkeypatch, step):
    stand_in_steps(monkeypatch)
    kept = make_sound(bare, DEFAULTS)

    def boom(*args):
        log = args[1] if step == "run_ffmpeg" else args[3]
        log.write_text("what ffmpeg said")
        (Path(args[0][-1]) if step == "run_ffmpeg" else args[1]).write_bytes(b"half a file")
        raise PipelineError("ffmpeg failed", log=str(log))

    monkeypatch.setattr(review_voice, step, boom)
    with pytest.raises(PipelineError, match="ffmpeg failed") as error:
        make_sound(bare, UNEVEN)
    assert names(bare) == [kept.name]
    log = bare.work / "review_voice.log"  # the log of the failure stays, where the error says it is
    assert error.value.extra["log"] == str(log) and log.read_text() == "what ffmpeg said"


def test_two_at_the_same_time_do_not_disturb_each_other(stage):
    """Two review servers on one project make the same sound at the same moment, with real ffmpeg."""
    results, start = [], threading.Barrier(2)

    def run():
        start.wait()
        results.append(make_sound(stage, DEFAULTS))

    threads = [threading.Thread(target=run) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    path = sound_path(stage, sound_id(stage, DEFAULTS))
    assert results == [path, path] and names(stage) == [path.name]
    assert loudness(path)[0] == pytest.approx(-14.0, abs=0.6)
