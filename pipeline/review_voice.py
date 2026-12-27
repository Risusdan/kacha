"""The treated sound of the review page: work/review-voice/<id>.mp4, the picture of work/review.mp4 with the sound of
the whole source as the voice settings treat it (pipeline.voice).

The page plays this file, so that the user hears the voice as the reel will have it; work/review.mp4 keeps the sound as
it was recorded. The picture is copied, not encoded again, and the whole source is there, so a time in the file is a
time in the transcript, as in review.mp4.

The name is an id worked out from the settings, the treatment (voice.VOICE_VERSION) and the two files it is made from,
so every setting has a file and an address of its own, and a page that plays one sound is not disturbed while the
next is made. The folder keeps the KEPT newest: the sound that plays and the one before it, which is there at once when
the user goes back to it.

A sound is made under names that no other run uses, so two servers on one project may make the same one at the same
time. What ffmpeg said about a failure stays in work/review_voice.log.
"""

import hashlib
import json
import os
import re
import secrets
import time
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path

from pipeline import voice
from pipeline.errors import PipelineError
from pipeline.media import run_ffmpeg
from pipeline.project import Project
from pipeline.render import AUDIO_BITRATE
from pipeline.review_video import review_video_path
from pipeline.voice import level_voice, shape_voice

KEPT = 2
SOUND_NAME = re.compile(r"[0-9a-f]{16}\.mp4")  # the only files of the folder that are ever removed by their age
# The files of a sound that is being made, and how long after its last write one can only be of a run that was killed:
# making a sound takes seconds, minutes at most.
PART_NAME = re.compile(r"[0-9a-f]{16}\.[0-9a-f]{16}\.(shaped\.wav|voice\.wav|part\.mp4|log)")
LEFTOVER_AGE_S = 3600


def _folder(p: Project) -> Path:
    return p.work / "review-voice"


def _source(p: Project) -> Path:
    return p.work / "audio48k.wav"


def sound_id(p: Project, settings: dict[str, str]) -> str:
    """The id of the sound `settings` give this project now: 16 hex digits. The two files count by their size and time,
    not their content, because the review page asks again and again. A file that is not there is a PipelineError."""
    files = []
    for path in (_source(p), review_video_path(p)):
        try:
            stat = path.stat()
        except OSError as error:
            raise PipelineError(f"cannot read {path}: {error.strerror or error}") from error
        files.append([stat.st_size, stat.st_mtime_ns])
    key = json.dumps([voice.VOICE_VERSION, sorted(settings.items()), files])
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


def sound_path(p: Project, sound: str) -> Path:
    """The file of the sound with the id `sound`."""
    return _folder(p) / f"{sound}.mp4"


def _join_args(picture: Path, sound: Path, out: Path) -> list[str]:
    """The ffmpeg arguments that put the picture of `picture` and the sound of `sound` into `out`, encoded as
    in the reel: the user judges the voice by it."""
    return ["-y", "-hide_banner", "-loglevel", "error", "-i", str(picture), "-i", str(sound), "-map", "0:v:0",
            "-map", "1:a:0", "-c:v", "copy", *voice.AAC, "-b:a", f"{AUDIO_BITRATE // 1000}k", "-ar", "48000", "-ac", "2",
            "-movflags", "+faststart", str(out)]


def _remove_older(p: Project, made: Path) -> None:
    """Keep `made` and the newest of the others, KEPT in all; files with another kind of name are not touched."""
    others = []
    for path in _folder(p).iterdir():
        if SOUND_NAME.fullmatch(path.name) and path != made:
            try:
                others.append((path.stat().st_mtime_ns, path))
            except FileNotFoundError:  # another server removed it
                continue
    for _, path in sorted(others, reverse=True)[KEPT - 1:]:
        with suppress(OSError):  # one that cannot be removed now goes with a later sound
            path.unlink()


def remove_leftovers(p: Project) -> None:
    """Remove the half files of runs that were killed: those of PART_NAME that are older than LEFTOVER_AGE_S."""
    with suppress(FileNotFoundError):  # no sound was ever made
        for path in list(_folder(p).iterdir()):
            if PART_NAME.fullmatch(path.name):
                with suppress(OSError):  # another server removed it, or it goes another time
                    if time.time() - path.stat().st_mtime > LEFTOVER_AGE_S:
                        path.unlink()


def make_sound(p: Project, settings: dict[str, str], wanted: Callable[[], bool] = lambda: True) -> Path | None:
    """Make the sound of `settings` for the review page and return its file; one that is there already is not made
    again. `wanted` is asked before each of the three steps (shape, level, join): once it is False the sound is given
    up. Returns None then, and when the source or the review video changed while the sound was made. Whatever happens,
    no half file stays (remove_leftovers sees to those of a process that is killed); a failure is a PipelineError and
    leaves the earlier sounds. See _remove_older for what goes once the sound is made."""
    sound = sound_id(p, settings)
    made = sound_path(p, sound)
    if made.is_file():
        os.utime(made)  # it counts as the newest
        return made
    folder = _folder(p)
    folder.mkdir(exist_ok=True)
    remove_leftovers(p)
    stem = f"{sound}.{secrets.token_hex(8)}"
    shaped, levelled, part, log = (folder / f"{stem}.{end}" for end in ("shaped.wav", "voice.wav", "part.mp4", "log"))
    steps = (
        lambda: shape_voice(_source(p), shaped, settings, log),
        lambda: level_voice(shaped, levelled, settings, log),
        lambda: run_ffmpeg(_join_args(review_video_path(p), levelled, part), log),
    )
    try:
        for step in steps:
            if not wanted():
                return None
            step()
        if sound_id(p, settings) != sound:
            return None
        os.replace(part, made)
    except PipelineError as error:
        if log.is_file():
            kept = p.work / "review_voice.log"
            os.replace(log, kept)
            raise PipelineError(error.message, **error.extra | {"log": str(kept)}) from error
        raise
    finally:
        for path in (shaped, levelled, part, log):
            path.unlink(missing_ok=True)
    _remove_older(p, made)
    return made
