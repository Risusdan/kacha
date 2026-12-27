"""The voice treatment (pipeline.voice): shape_voice, which works on the whole source sound as the voice settings say,
and level_voice, which brings a sound to the target loudness with one gain and a limiter."""

import re
from itertools import product
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from helpers import MEIJIA, loudness

from pipeline.errors import PipelineError
from pipeline.media import run_ffmpeg
from pipeline.punch import Shot
from pipeline.render import AUDIO_BITRATE, build_ffmpeg_args
from pipeline.voice import AAC, MAX_BASE_GAIN_DB, TARGETS_LUFS, level_voice, shape_filters, shape_voice
from pipeline.voice_settings import DEFAULTS, ITEMS

RATE = 48000
WINDOW = RATE * 2 // 5  # 400 ms
STRONGEST = {"denoise": "off", "even": "mid", "clarity": "more", "loudness": "louder"}
PLAIN = {"denoise": "off", "even": "off", "clarity": "off", "loudness": "standard"}
ONE_CHANGED = [DEFAULTS] + [DEFAULTS | {item.key: value} for item in ITEMS for value, _ in item.options
                            if value != DEFAULTS[item.key]]


def name_of(settings: dict[str, str]) -> str:
    return "-".join(settings.values())


def speech(gain_db: float = 0.0) -> np.ndarray:
    """The Meijia fixture speech (mono, 48 kHz), scaled by `gain_db`."""
    data, rate = sf.read(str(MEIJIA / "fixture.wav"), dtype="float32")
    assert rate == RATE and data.ndim == 1
    return data * np.float32(10 ** (gain_db / 20))


def both(samples: np.ndarray) -> np.ndarray:
    """`samples` on two channels, as prep gives the sound to the treatment."""
    return np.repeat(samples[:, None], 2, axis=1)


def level_db(samples: np.ndarray) -> float:
    return float(20 * np.log10(np.sqrt(np.mean(np.square(samples, dtype=np.float64))) + 1e-12))


def lag_s(out: np.ndarray, reference: np.ndarray, search_ms: int = 100) -> float:
    """How many seconds later than `reference` the sound of `out` comes, from the peak of the cross-correlation of
    their 1 ms envelopes."""
    def envelope(x):
        usable = len(x) // 48 * 48
        e = np.abs(x[:usable]).reshape(-1, 48).mean(axis=1)
        return e - e.mean()

    a, b = envelope(out), envelope(reference)
    n = min(len(a), len(b)) - 2 * search_ms
    core = a[search_ms:search_ms + n]
    scores = {lag: float(np.dot(core, b[search_ms - lag:search_ms - lag + n]))
              for lag in range(-search_ms, search_ms + 1)}
    return max(scores, key=scores.get) / 1000


def window_levels(samples: np.ndarray) -> np.ndarray:
    """The level in dB of every 400 ms of `samples` (mono)."""
    usable = len(samples) // WINDOW * WINDOW
    windows = samples[:usable].astype(np.float64).reshape(-1, WINDOW)
    return 10 * np.log10((windows ** 2).mean(axis=1) + 1e-12)


def room_noise(length: int, level: float) -> np.ndarray:
    """Steady noise mostly below 500 Hz (a moving average over 2 ms), as the noise of the real recording was."""
    noise = np.convolve(np.random.default_rng(7).standard_normal(length), np.ones(96) / 96, mode="same")
    return noise * 10 ** (level / 20) / np.sqrt(np.mean(noise ** 2))


def shaped(tmp_path, samples: np.ndarray, settings: dict[str, str] = DEFAULTS, name: str = "shaped") -> np.ndarray:
    """`samples`, on two channels, through shape_voice: one of them, as float32."""
    src, out = tmp_path / f"{name}.src.wav", tmp_path / f"{name}.wav"
    sf.write(str(src), both(samples.astype("float32")), RATE, subtype="FLOAT")
    shape_voice(src, out, settings, tmp_path / f"{name}.log")
    data, rate = sf.read(str(out), dtype="float32")
    assert rate == RATE and np.array_equal(data[:, 0], data[:, 1])
    return data[:, 0]


# ---- the filters --------------------------------------------------------------------------------


def test_the_default_filters_are_the_chain_the_user_chose_by_ear():
    """Version F of the listening test on 2026-11-14 (a low cut at 80 Hz, FFT denoise of 12 dB with a noise floor of
    -35 dB, 2 dB less around 250 Hz, 3 dB more above 2.5 kHz), and from the one on 2026-12-27 the evening out and 3 dB
    more around 3.5 kHz; then -14 LUFS."""
    filters = shape_filters(DEFAULTS, RATE, 0.0, 0.0)
    for part in ("highpass=f=80", "afftdn=nr=12:nf=-35", "equalizer=f=250:t=o:w=1:g=-2,highshelf=f=2500:g=3",
                 "agate=threshold=-38dB", "acompressor=threshold=-26dB:ratio=3", "equalizer=f=3500:t=o:w=1.5:g=3"):
        assert filters.count(part) == 1, part
    assert TARGETS_LUFS == {"standard": -14.0, "louder": -11.5}


GATE = "agate=threshold=-38dB:ratio=2:range=0.3:attack=10:release=250:knee=6:detection=rms"
PARTS = {
    "denoise": {"off": (), "light": ("afftdn=nr=6:nf=-35", "equalizer=f=250:t=o:w=1:g=-1,highshelf=f=2500:g=1.5"),
                "mid": ("afftdn=nr=12:nf=-35", "equalizer=f=250:t=o:w=1:g=-2,highshelf=f=2500:g=3")},
    "even": {"off": (),
             "mid": (GATE, "acompressor=threshold=-26dB:ratio=3:attack=8:release=120:knee=6:detection=rms")},
    "clarity": {"off": (), "some": ("equalizer=f=3500:t=o:w=1.5:g=3",), "more": ("equalizer=f=3500:t=o:w=1.5:g=5",)},
    "loudness": {"standard": (), "louder": ()},
}


@pytest.mark.parametrize("settings", [dict(zip(PARTS, values)) for values in product(*PARTS.values())], ids=name_of)
def test_every_combination_has_each_of_its_filters_once_and_in_order(settings):
    filters = shape_filters(settings, RATE, 1.5, 2.5)
    parts = ["highpass=f=80", *(part for key, value in settings.items() for part in PARTS[key][value])]
    places = [filters.index(part) for part in parts]
    assert places == sorted(places)
    kinds = re.findall(r"(?:^|,)([a-z]+)=", filters)
    denoise, even, clarity = (settings[key] != "off" for key in ("denoise", "even", "clarity"))
    for kind, count in (("highpass", 1), ("afftdn", denoise), ("highshelf", denoise), ("atrim", denoise),
                        ("agate", even), ("acompressor", even), ("volume", 1 + even),
                        ("equalizer", denoise + clarity)):
        assert kinds.count(kind) == count, kind
    assert ",," not in filters and not filters.endswith(",")


def test_the_gain_before_the_evening_out_is_taken_back_only_for_a_very_quiet_recording():
    """One that the first gain cannot bring to its level: the second must not carry it on to the target."""
    quiet = shape_filters(DEFAULTS, RATE, MAX_BASE_GAIN_DB, 10.0)
    assert re.findall(r"volume=([^,]+)dB", quiet) == ["17.5", "10.0", "-10.0"]
    assert quiet.index("acompressor") < quiet.index("volume=-10.0dB")
    assert re.findall(r"volume=([^,]+)dB", shape_filters(DEFAULTS, RATE, 17.4, 6.5)) == ["17.4", "6.5"]


# ---- both functions, on speech ------------------------------------------------------------------


@pytest.mark.parametrize("settings", [*ONE_CHANGED, STRONGEST], ids=name_of)
def test_the_voice_comes_out_at_the_target_in_its_place_and_under_the_limit(tmp_path, settings):
    src, middle, out = tmp_path / "audio.wav", tmp_path / "shaped.wav", tmp_path / "voice.wav"
    quiet = speech(-10.0)
    sf.write(str(src), both(quiet), RATE, subtype="PCM_16")
    assert loudness(src)[0] < -28  # the test starts from a voice far below the target

    shape_voice(src, middle, settings, tmp_path / "shape.log")
    result = level_voice(middle, out, settings, tmp_path / "level.log")

    integrated, true_peak = loudness(out)
    assert integrated == pytest.approx(TARGETS_LUFS[settings["loudness"]], abs=0.5)
    assert true_peak <= -1.9
    assert result["loudness_out_lufs"] == pytest.approx(integrated, abs=0.2) and result["limit_db"] == -2.0
    assert (sf.info(str(middle)).subtype, sf.info(str(out)).subtype) == ("FLOAT", "PCM_24")
    for path in (middle, out):
        data, rate = sf.read(str(path), dtype="float32", always_2d=True)
        assert rate == RATE and data.shape == (len(quiet), 2)  # every sample, the same channels
        assert abs(lag_s(data[:, 0], quiet)) <= 0.002


@pytest.mark.parametrize("settings", [DEFAULTS, STRONGEST], ids=name_of)
def test_how_loud_the_recording_is_does_not_change_the_treatment(tmp_path, settings):
    """The noise floor of the denoise and the thresholds of the compressor are fixed numbers, so the recording is
    brought to one level before them."""
    plain, *others = [shaped(tmp_path, speech(gain), settings, f"at{gain}") for gain in (0.0, 6.0, -10.0)]
    for other in others:
        assert np.abs(window_levels(other) - window_levels(plain)).max() <= 0.5


def test_even_brings_the_loud_and_the_quiet_parts_closer(tmp_path):
    voice = speech()
    data = np.concatenate([voice, voice * np.float32(10 ** (-12 / 20))])

    def difference(even: str) -> float:
        out = shaped(tmp_path, data, PLAIN | {"even": even}, even)
        return level_db(out[:len(voice)]) - level_db(out[len(voice):])

    off, mid = difference("off"), difference("mid")
    assert mid <= off - 3, (off, mid)


def test_each_step_of_denoise_makes_the_pauses_quieter(tmp_path):
    """Steady room noise under the whole recording, alone for its first 3 s."""
    voice, lead = speech(), 3 * RATE
    data = np.concatenate([np.zeros(lead), voice]) + room_noise(lead + len(voice), -48)
    pause, talk = slice(RATE // 2, lead - RATE // 2), slice(lead, lead + len(voice))

    def gap(denoise: str) -> float:
        out = shaped(tmp_path, data, PLAIN | {"denoise": denoise}, denoise)
        return level_db(out[talk]) - level_db(out[pause])

    off, light, mid = gap("off"), gap("light"), gap("mid")
    assert light >= off + 1.5 and mid >= light + 1.5 and mid >= off + 4, (off, light, mid)


def test_each_step_of_clarity_raises_the_band_around_3500_hz(tmp_path):
    def band(clarity: str) -> float:
        out = shaped(tmp_path, speech(), PLAIN | {"clarity": clarity}, clarity)
        power = np.abs(np.fft.rfft(out)) ** 2
        hz = np.fft.rfftfreq(len(out), 1 / RATE)
        return float(10 * np.log10(power[(hz >= 3000) & (hz <= 4000)].sum()))

    off, some, more = band("off"), band("some"), band("more")
    assert some == pytest.approx(off + 3, abs=0.7) and more == pytest.approx(off + 5, abs=0.7)


def test_shaping_keeps_the_last_words(tmp_path):
    """The denoise holds back the end of the sound; shape_voice gets it out: a tone in the last 20 ms of the input is
    in the last 20 ms of the output."""
    tone = 0.3 * np.sin(2 * np.pi * 1000 * np.arange(960) / RATE)
    out = shaped(tmp_path, np.concatenate([speech(), np.zeros(RATE // 2), tone]))
    assert level_db(out[-960:]) > level_db(out[-RATE // 2:-RATE // 4]) + 20  # the tone, over the gap before it


# ---- sounds that are not speech -----------------------------------------------------------------


@pytest.mark.parametrize("settings", [*ONE_CHANGED, STRONGEST], ids=name_of)
def test_silence_stays_silent(tmp_path, settings):
    middle, out = tmp_path / "shaped.wav", tmp_path / "voice.wav"
    assert np.abs(shaped(tmp_path, np.zeros(2 * RATE), settings)).max() == 0.0
    result = level_voice(middle, out, settings, tmp_path / "level.log", aac_bitrate=256_000)
    data, _ = sf.read(str(out), dtype="float32")
    assert result["gain_db"] == 0.0 and len(data) == 2 * RATE and np.abs(data).max() == 0.0


@pytest.mark.parametrize("settings", [DEFAULTS, PLAIN, PLAIN | {"even": "mid"}, STRONGEST], ids=name_of)
def test_a_nearly_silent_recording_is_not_raised_to_speech_level(tmp_path, settings):
    """Noise at -65 dBFS and nothing else: the gains have their limits, so it stays far below the target."""
    shaped(tmp_path, room_noise(4 * RATE, -65), settings)
    level_voice(tmp_path / "shaped.wav", tmp_path / "voice.wav", settings, tmp_path / "level.log")
    assert loudness(tmp_path / "voice.wav")[0] < TARGETS_LUFS["standard"] - 6


@pytest.mark.parametrize("settings", [DEFAULTS, STRONGEST], ids=name_of)
@pytest.mark.parametrize("channels", [1, 2])
def test_a_very_short_sound_and_two_channels_work(tmp_path, settings, channels):
    voice = speech()[RATE:RATE + RATE * 3 // 10]
    src, middle, out = tmp_path / "audio.wav", tmp_path / "shaped.wav", tmp_path / "voice.wav"
    sf.write(str(src), np.repeat(voice[:, None], channels, axis=1), RATE, subtype="PCM_16")
    shape_voice(src, middle, settings, tmp_path / "shape.log")
    level_voice(middle, out, settings, tmp_path / "level.log", aac_bitrate=256_000)
    for path in (middle, out):
        info = sf.info(str(path))
        assert (info.frames, info.channels, info.samplerate) == (len(voice), channels, RATE)


# ---- the peaks after the encoder ----------------------------------------------------------------


@pytest.fixture
def middle(tmp_path):
    """The fixture speech through shape_voice with the default settings."""
    shaped(tmp_path, speech())
    return tmp_path / "shaped.wav"


def test_the_trial_is_encoded_as_the_reel_is(tmp_path, middle, monkeypatch):
    """The encoder's peaks depend on every option it gets, so a trial with others says nothing about the reel."""
    runs = []
    monkeypatch.setattr("pipeline.voice.run_ffmpeg", lambda args, log: runs.append(args) or run_ffmpeg(args, log))
    level_voice(middle, tmp_path / "voice.wav", DEFAULTS, tmp_path / "level.log", aac_bitrate=AUDIO_BITRATE)
    reel = build_ffmpeg_args(Path("/v.mov"), Path("/c.wav"), [Shot(0.0, 1.0, "s01", 1, 0.5, 0.5)], (0, 0, 1080, 1920),
                             tmp_path / "o.mp4", tmp_path / "f.txt")
    encoder = reel[reel.index("-c:a"):reel.index("-movflags")]
    trials = [args for args in runs if "aac" in args]
    assert trials and all(args[args.index("-c:a"):-1] == encoder for args in trials)


@pytest.mark.parametrize("bitrate", [256_000, 96_000])
def test_the_peaks_stay_under_minus_1_dbtp_in_aac(tmp_path, bitrate):
    shaped(tmp_path, speech(), STRONGEST)
    out, encoded = tmp_path / "voice.wav", tmp_path / "voice.m4a"
    level_voice(tmp_path / "shaped.wav", out, STRONGEST, tmp_path / "level.log", aac_bitrate=bitrate)
    run_ffmpeg(["-y", "-i", str(out), *AAC, "-b:a", str(bitrate), "-ac", "2", str(encoded)],
               tmp_path / "aac.log")
    assert loudness(encoded)[1] <= -1.0
    assert [path.name for path in tmp_path.glob("*.m4a")] == ["voice.m4a"]  # the trial file is gone


def test_a_voice_with_high_peaks_reaches_the_louder_target(tmp_path):
    """One channel only makes the peaks stand 3 dB further above the loudness: the limiter then takes back a good part
    of every dB of gain, and the correction of the gain has to allow for that."""
    src, out = tmp_path / "shaped.wav", tmp_path / "voice.wav"
    sf.write(str(src), speech(), RATE, subtype="FLOAT")
    level_voice(src, out, DEFAULTS | {"loudness": "louder"}, tmp_path / "level.log")
    assert loudness(out)[0] == pytest.approx(-11.5, abs=0.5)


def test_a_peak_over_the_limit_after_encoding_lowers_the_limiter(tmp_path, middle, monkeypatch):
    peaks = iter([-0.4, -1.1])  # 0.6 dB over -1 dBTP, then under it
    monkeypatch.setattr("pipeline.voice._encoded_peak", lambda wav, bitrate, log: next(peaks))
    result = level_voice(middle, tmp_path / "voice.wav", DEFAULTS, tmp_path / "level.log", aac_bitrate=256_000)
    assert result["limit_db"] == pytest.approx(-2.7)
    integrated, true_peak = loudness(tmp_path / "voice.wav")
    assert true_peak <= -2.6 and integrated == pytest.approx(-14.0, abs=0.5)


def test_a_peak_that_stays_over_the_limit_is_an_error(tmp_path, middle, monkeypatch):
    asked = []
    monkeypatch.setattr("pipeline.voice._encoded_peak", lambda wav, bitrate, log: asked.append(bitrate) or -0.4)
    with pytest.raises(PipelineError, match="the voice peaks over -1 dBTP after encoding") as error:
        level_voice(middle, tmp_path / "voice.wav", DEFAULTS, tmp_path / "level.log", aac_bitrate=256_000)
    assert asked == [256_000] * 3 and error.value.extra.get("log") == str(tmp_path / "level.log")
    assert not (tmp_path / "voice.wav").exists()


# ---- failures -----------------------------------------------------------------------------------


@pytest.mark.parametrize("treat", [shape_voice, level_voice])
def test_a_file_that_cannot_be_read_is_refused(tmp_path, treat):
    with pytest.raises(PipelineError, match="cannot read .*missing.wav"):
        treat(tmp_path / "missing.wav", tmp_path / "out.wav", DEFAULTS, tmp_path / "voice.log")
    assert not (tmp_path / "out.wav").exists()


@pytest.mark.parametrize("treat", [shape_voice, level_voice])
def test_a_failed_ffmpeg_run_names_its_log_and_leaves_no_file(tmp_path, monkeypatch, treat):
    src, out, log = tmp_path / "in.wav", tmp_path / "out.wav", tmp_path / "voice.log"
    sf.write(str(src), speech(), RATE, subtype="PCM_16")

    def failing_write(args, log_path, cwd=None):
        if str(out) in args:  # the run that writes the sound: it leaves half a file, then fails
            out.write_bytes(b"half a file")
            raise PipelineError("ffmpeg failed with exit code 1", log=str(log_path))
        run_ffmpeg(args, log_path, cwd)

    monkeypatch.setattr("pipeline.voice.run_ffmpeg", failing_write)
    with pytest.raises(PipelineError) as error:
        treat(src, out, DEFAULTS, log)
    assert error.value.extra.get("log") == str(log)
    assert not out.exists()
