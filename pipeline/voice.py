"""The voice treatment: the sound of the recording is cleaned up as the voice settings say (pipeline.voice_settings)
and brought to the loudness of other reels. The render and the review page both use it, so that what the user hears
on the page is what the reel has.

shape_voice makes the tone, on the whole source sound: a low cut at 80 Hz, the denoise, the evening out of loud and
quiet parts, the clarity. Working on the whole source means that its result does not depend on what is cut out.
level_voice then brings a sound (the cut reel, or the whole source for the page) to the target loudness.

The denoise `mid` was chosen by ear on 2026-11-14, from seven versions of a real phone recording that was quiet
(-25.6 LUFS) and had steady room noise below 1 kHz: FFT denoise, 2 dB less around 250 Hz (the boom of a voice recorded
from too far) and 3 dB more above 2.5 kHz (what the denoise takes from the voice, put back; the room noise had almost
nothing up there, so this brings no noise back). `light` is half of each. The other values were measured on three
recordings on 2026-12-23 (docs/superpowers/specs/2026-12-23-voice-settings-design.md, section 9).

The noise floor of the denoise and the thresholds of the gate and the compressor are fixed numbers, so what they do
depends on how loud the sound is: the same recording 10 dB quieter lost 11.6 dB of its pauses instead of 6.3. The
sound is therefore brought to BASE_LUFS before the denoise and to EVEN_LUFS before the gate and the compressor. The
gate lowers the pauses by a few dB at most, because the compressor brings them closer to the speech. In a
recording so quiet that MAX_BASE_GAIN_DB does not bring it to BASE_LUFS, the gain before them is taken back after them:
otherwise it adds to what level_voice may give, and noise alone at -65 dBFS came out at the target.

The target loudness is reached with one gain for the whole sound, then a limiter on the peaks. ffmpeg's loudnorm was
not used: when a recording is about 11 dB too quiet its peaks leave no room for one plain gain, so it falls back to its
dynamic mode, which raises the quiet parts more than the speech, and the noise in the pauses with them; measured on
that recording, it undid what the denoise had taken away.

The limiter works at 192 kHz, where the peaks between the samples of the 48 kHz sound are samples too: at 48 kHz it let
them through (-0.5 dBTP for a limit of -1.5 dB). The AAC encoder moves the peaks again, by an amount that cannot be
known before (see AAC), so for the reel level_voice encodes its result, measures it
and lowers the limiter when that is over MAX_TRUE_PEAK_DB.
"""

import re
from pathlib import Path

import soundfile as sf

from pipeline.errors import PipelineError
from pipeline.media import run_ffmpeg

# Goes up with every change of what the settings do to the sound, so that the review page makes its sounds anew
# (review_voice.sound_id). The reel follows project.FORMAT_VERSIONS.
VOICE_VERSION = 1
LOW_CUT = "highpass=f=80"
DENOISE = {  # each option as (the denoise, the equalizer after it); none for "off"
    "light": ("afftdn=nr=6:nf=-35", "equalizer=f=250:t=o:w=1:g=-1,highshelf=f=2500:g=1.5"),
    "mid": ("afftdn=nr=12:nf=-35", "equalizer=f=250:t=o:w=1:g=-2,highshelf=f=2500:g=3"),
}
GATE = "agate=threshold=-38dB:ratio=2:range=0.3:attack=10:release=250:knee=6:detection=rms"
# A stronger step (-30 dB, 5:1) was tried and taken out: the user heard no difference from this one.
EVEN = {"mid": "acompressor=threshold=-26dB:ratio=3:attack=8:release=120:knee=6:detection=rms"}
CLARITY = {"some": "equalizer=f=3500:t=o:w=1.5:g=3", "more": "equalizer=f=3500:t=o:w=1.5:g=5"}
# afftdn gives its output DENOISE_DELAY_S late and drops as much of the end (measured with ffmpeg 9.0.2, by its
# output_mode=input: 1200 samples at 48 kHz, 1102 at 44.1 kHz, 400 at 16 kHz). shape_filters pads the end and trims
# the start by that much, so the voice stays on the picture and keeps its last words.
DENOISE_DELAY_S = 0.025
BASE_LUFS = -26.5  # the loudness the sound is brought to before the denoise
EVEN_LUFS = -20.0  # and before the gate and the compressor
TARGETS_LUFS = {"standard": -14.0, "louder": -11.5}  # -14 is the usual target of social video, not a Meta rule
# The most each gain may add, so that a recording with nearly nothing in it is not raised to noise.
MAX_BASE_GAIN_DB = 17.5
MAX_EVEN_GAIN_DB = 10.0
MAX_LEVEL_GAIN_DB = 24.0
SILENCE_LUFS = -70.0  # what ebur128 reports for silence (and anything under its gate): no gain at all
TOLERANCE_LU = 0.5  # how far from its target the written sound may be before the gain is corrected
MAX_PASSES = 3  # writes of the sound at most for one limit: the first, and two corrections of the gain
MIN_SLOPE = 0.25  # the least loudness a dB of gain is taken to give when the gain is corrected
LIMIT_DB = -2.0
LIMITER_RATE = 192_000
MAX_TRUE_PEAK_DB = -1.0  # of the reel's AAC
LIMIT_MARGIN_DB = 0.1  # how much further than the excess the limiter goes down
# The AAC encoder of the reel, without three tools meant for low bitrates (temporal noise shaping, noise substitution,
# intensity stereo). With them, and at 192 kbit/s without them too, one frame now and then came out up to 4 dB louder
# than it went in, at a place that changed with every limit, so that lowering the limiter did not help: 2 to 5 of 27
# encodes of speech peaked more than 1 dB over the limiter. At 256 kbit/s without them none did (0.7 dB at most;
# measured on 2026-12-26 on three recordings, ffmpeg 9.0.2).
AAC = ["-c:a", "aac", "-aac_tns", "0", "-aac_pns", "0", "-aac_is", "0"]
MAX_LIMITS = 3  # limits tried at most: LIMIT_DB, and two lower ones
_INTEGRATED = re.compile(r"Integrated loudness:\s*I:\s*(-?\d+(?:\.\d+)?) LUFS")
_TRUE_PEAK = re.compile(r"Peak:\s*(-?\d+(?:\.\d+)?|-inf) dBFS")


def _gain_db(loudness_lufs: float, target_lufs: float, most_db: float) -> float:
    """The gain in dB from `loudness_lufs` to `target_lufs`: at most `most_db`, and 0 for silence."""
    if loudness_lufs <= SILENCE_LUFS:
        return 0.0
    return round(min(target_lufs - loudness_lufs, most_db), 2)


def shape_filters(settings: dict[str, str], rate: int, base_gain_db: float, even_gain_db: float | None = None) -> str:
    """The ffmpeg filters of shape_voice for sound at `rate` Hz, with the gain to BASE_LUFS and the gain to EVEN_LUFS
    (read only with `even` on). Without an `even_gain_db` it is the part before the gate and the compressor, which is
    what that gain is measured on."""
    # volume comes first: it turns the samples into floats, so nothing after it rounds them to 16 bits
    parts = [f"volume={base_gain_db}dB", LOW_CUT]
    if settings["denoise"] in DENOISE:
        denoise, equalizer = DENOISE[settings["denoise"]]
        delay = int(rate * DENOISE_DELAY_S)
        parts = [f"apad=pad_len={delay}", *parts, denoise, f"atrim=start_sample={delay}", "asetpts=PTS-STARTPTS",
                 equalizer]
    if settings["even"] in EVEN:
        if even_gain_db is None:
            return ",".join(parts)
        parts += [f"volume={even_gain_db}dB", GATE, EVEN[settings["even"]]]
        if base_gain_db >= MAX_BASE_GAIN_DB:  # a very quiet recording: see the module text
            parts.append(f"volume={-even_gain_db}dB")
    if settings["clarity"] in CLARITY:
        parts.append(CLARITY[settings["clarity"]])
    return ",".join(parts)


def _level_filters(gain_db: float, limit_db: float, rate: int, samples: int) -> str:
    """The gain, then alimiter at `limit_db` and LIMITER_RATE: a 5 ms lookahead whose delay it takes back (latency), and
    no auto level (which would raise the whole sound to the limit). The way there and back may lose or add a few
    samples at the end, so the end is padded and cut to `samples`."""
    return (f"volume={gain_db}dB,aresample={LIMITER_RATE},"
            f"alimiter=limit={10 ** (limit_db / 20):.4f}:attack=5:release=50:level=0:latency=1,"
            f"aresample={rate},apad=whole_len={samples},atrim=end_sample={samples}")


def _info(wav: Path) -> tuple[int, int]:
    """The rate and the number of samples (of one channel) of `wav`."""
    try:
        info = sf.info(str(wav))
    except (OSError, RuntimeError) as error:  # soundfile's LibsndfileError is a RuntimeError
        raise PipelineError(f"cannot read {wav}: {error}") from error
    return info.samplerate, info.frames


def _measured(sound: Path, filters: str, pattern: re.Pattern, what: str, log: Path) -> float:
    run_ffmpeg(["-hide_banner", "-nostats", "-i", str(sound), "-vn", "-af", filters, "-f", "null", "-"], log)
    found = pattern.findall(log.read_text(encoding="utf-8", errors="replace"))
    if not found:
        raise PipelineError(f"could not measure the {what} of the voice", log=str(log))
    return float(found[-1])


def _loudness(wav: Path, filters: str, log: Path) -> float:
    """The integrated loudness in LUFS of `wav` through `filters`, as ebur128 measures it."""
    return _measured(wav, f"{filters},ebur128=framelog=quiet", _INTEGRATED, "loudness", log)


def _encoded_peak(wav: Path, bitrate: int, log: Path) -> float:
    """The true peak in dBTP of `wav` as the AAC of the reel: encoded at `bitrate` bit/s to a file next to it, which
    is removed again."""
    trial = wav.with_name(f"{wav.stem}.trial.m4a")
    try:
        run_ffmpeg(["-hide_banner", "-nostats", "-y", "-i", str(wav), *AAC, "-b:a", f"{bitrate // 1000}k",
                    "-ar", "48000", "-ac", "2", str(trial)], log)
        return _measured(trial, "ebur128=peak=true:framelog=quiet", _TRUE_PEAK, "peaks", log)
    finally:
        trial.unlink(missing_ok=True)


def _write(src_wav: Path, filters: str, codec: str, out_wav: Path, log: Path) -> None:
    run_ffmpeg(["-hide_banner", "-nostats", "-y", "-i", str(src_wav), "-af", filters, "-c:a", codec, str(out_wav)], log)


def shape_voice(src_wav: Path, out_wav: Path, settings: dict[str, str], log: Path) -> None:
    """Write `src_wav`, treated as `settings` say but for the loudness, to `out_wav`: 32-bit float, the rate, channels
    and length of `src_wav`, every sound where it was. ffmpeg's log goes to `log` (each run overwrites it); a failure
    of any run raises its PipelineError, which names `log`, and leaves no `out_wav`."""
    rate, _ = _info(src_wav)
    try:
        base = _gain_db(_loudness(src_wav, LOW_CUT, log), BASE_LUFS, MAX_BASE_GAIN_DB)
        even = 0.0
        if settings["even"] in EVEN:
            before = _loudness(src_wav, shape_filters(settings, rate, base), log)
            even = _gain_db(before, EVEN_LUFS, MAX_EVEN_GAIN_DB)
        _write(src_wav, shape_filters(settings, rate, base, even), "pcm_f32le", out_wav, log)
    except PipelineError:
        out_wav.unlink(missing_ok=True)
        raise


def _reach(src_wav: Path, out_wav: Path, target: float, loudness: float, gain: float, limit: float,
           log: Path) -> tuple[float, float]:
    """Write `src_wav` with `gain` and the limiter at `limit` to `out_wav`, and again with a corrected gain while it is
    further than TOLERANCE_LU from `target`: at most MAX_PASSES writes, never more than MAX_LEVEL_GAIN_DB, silence once.
    The limiter takes loudness back where the peaks stand far above the speech, so a dB of gain gives less than a dB of
    loudness; how much less is taken from the two writes before (MIN_SLOPE at least). Returns the gain and the loudness
    of what was written."""
    rate, samples = _info(src_wav)
    slope, before = 1.0, None
    for written in range(1, MAX_PASSES + 1):
        _write(src_wav, _level_filters(gain, limit, rate, samples), "pcm_s24le", out_wav, log)
        reached = _loudness(out_wav, "anull", log)
        shortfall = target - reached
        if (loudness <= SILENCE_LUFS or abs(shortfall) <= TOLERANCE_LU or written == MAX_PASSES
                or (gain >= MAX_LEVEL_GAIN_DB and shortfall > 0)):
            break
        if before is not None and gain != before[0]:
            slope = min(max((reached - before[1]) / (gain - before[0]), MIN_SLOPE), 1.0)
        before = gain, reached
        gain = round(min(gain + shortfall / slope, MAX_LEVEL_GAIN_DB), 2)
    return gain, reached


def level_voice(src_wav: Path, out_wav: Path, settings: dict[str, str], log: Path,
                aac_bitrate: int | None = None) -> dict:
    """Write `src_wav` at the target loudness of `settings`, its peaks limited, to `out_wav` (24-bit PCM, the rate,
    channels and length of `src_wav`, every sound where it was). See _reach for how the loudness is reached.

    With `aac_bitrate` (bit/s) the result is also held against MAX_TRUE_PEAK_DB as AAC: while it is over it, the sound
    is written again with the limiter lower by the excess and LIMIT_MARGIN_DB, for at most MAX_LIMITS limits in all; a
    voice still over it then raises PipelineError.

    Returns gain_db, loudness_out_lufs (of `out_wav`) and limit_db (the limit used). ffmpeg's log goes to `log` (each
    run overwrites it); any PipelineError names `log` and leaves no `out_wav`."""
    target, limit = TARGETS_LUFS[settings["loudness"]], LIMIT_DB
    _info(src_wav)  # a file that cannot be read is refused before anything runs
    try:
        loudness = _loudness(src_wav, "anull", log)
        gain = _gain_db(loudness, target, MAX_LEVEL_GAIN_DB)
        for tried in range(1, MAX_LIMITS + 1):
            gain, reached = _reach(src_wav, out_wav, target, loudness, gain, limit, log)
            peak = MAX_TRUE_PEAK_DB if aac_bitrate is None else _encoded_peak(out_wav, aac_bitrate, log)
            if peak <= MAX_TRUE_PEAK_DB:
                break
            if tried == MAX_LIMITS:
                raise PipelineError("the voice peaks over -1 dBTP after encoding", log=str(log))
            limit = round(limit - (peak - MAX_TRUE_PEAK_DB) - LIMIT_MARGIN_DB, 2)
    except PipelineError:
        out_wav.unlink(missing_ok=True)
        raise
    return {"gain_db": gain, "loudness_out_lufs": reached, "limit_db": limit}
