"""Offline stereo WAV rendering with the standard library.

The renderer reads PCM and float WAV stems, synthesizes baked MIDI with a
built-in drum kit and a harmonic oscillator, applies Punch-in FX to stems
and writes 16-bit stereo PCM. All noise comes from seeded mulberry32 streams,
so the same inputs always give the same bytes.

Generated drum overlays (perc_kick_snare_fill and perc_hat_groove) are the
notes that punch_fx already generates. The synthesizer renders them on the
percussion bus, so live playback and offline renders hear the same hits and
stems never play an overlay twice.
"""

import hashlib
import math
import struct
import sys
from array import array
from bisect import bisect_right
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from .atomic_io import replace_bytes
from .edit_log import FxSpan, NoteEvent, span_order_key
from .fx_spec import EFFECTS
from .punch_fx import (
    MIDI_TARGET_PREFIX,
    STEM_TARGET_PREFIX,
    BakedPerformance,
    ControlEvent,
    decode_midi_target,
    default_track_group,
    evaluate_stem_overlay_notes,
    is_stem_target,
    mulberry32,
)

DEFAULT_SAMPLE_RATE = 44100
MIN_SAMPLE_RATE = 8000
MAX_SAMPLE_RATE = 192000
PITCH_BEND_RANGE = 2  # Semitones at full bend, the General MIDI default.
LIMIT_KNEE = 0.92
PERCUSSION_CHANNEL = 9
MIDI_BUS_GAIN = 0.5  # Headroom for dense MIDI before stems and the limiter.
MUTE_FADE_SEC = 0.004  # The fade that chokes a sound at a Mute start.

_PCM = 1
_FLOAT = 3
_EXTENSIBLE = 0xFFFE
_BIG_ENDIAN = sys.byteorder == "big"


def check_sample_rate(rate: object) -> int:
    if type(rate) is not int or not MIN_SAMPLE_RATE <= rate <= MAX_SAMPLE_RATE:
        raise ValueError(f"sample rate must be {MIN_SAMPLE_RATE} to {MAX_SAMPLE_RATE} Hz")
    return rate


# WAV reading.


@dataclass(frozen=True)
class WavInfo:
    sample_rate: int
    channels: int
    frame_count: int
    bits_per_sample: int
    sample_format: str  # "pcm" or "float"

    @property
    def duration_sec(self) -> float:
        return self.frame_count / self.sample_rate


def _parse(source, *, load: bool) -> tuple[WavInfo, bytes]:
    header = source.read(12)
    if len(header) < 12 or header[:4] != b"RIFF" or header[8:12] != b"WAVE":
        raise ValueError("not a RIFF WAVE file")
    fmt: tuple[int, int, int, int, int] | None = None
    while True:
        chunk = source.read(8)
        if len(chunk) < 8:
            raise ValueError("WAV file has no data chunk")
        kind, size = chunk[:4], struct.unpack("<I", chunk[4:])[0]
        if kind == b"fmt ":
            body = source.read(size + (size & 1))
            if size < 16 or len(body) < 16:
                raise ValueError("invalid WAV fmt chunk")
            code, channels, rate, _, align, bits = struct.unpack("<HHIIHH", body[:16])
            if code == _EXTENSIBLE:
                if size < 40 or len(body) < 40:
                    raise ValueError("invalid extensible WAV fmt chunk")
                code = struct.unpack("<H", body[24:26])[0]
            fmt = (code, channels, rate, align, bits)
        elif kind == b"data":
            if fmt is None:
                raise ValueError("WAV data chunk before fmt chunk")
            break
        else:
            source.seek(size + (size & 1), 1)
    code, channels, rate, align, bits = fmt
    if code == _PCM and bits in (8, 16, 24, 32):
        sample_format = "pcm"
    elif code == _FLOAT and bits in (32, 64):
        sample_format = "float"
    else:
        raise ValueError(f"unsupported WAV encoding (format {code}, {bits} bits)")
    if channels not in (1, 2):
        raise ValueError(f"unsupported WAV channel count: {channels}")
    if not 1 <= rate <= 768000 or align != channels * bits // 8:
        raise ValueError("invalid WAV fmt chunk")
    data = b""
    if load:
        data = source.read(size)
        frames = len(data) // align
        data = data[: frames * align]
    else:
        here = source.tell()
        end = source.seek(0, 2)
        frames = min(size, end - here) // align
    return WavInfo(rate, channels, frames, bits, sample_format), data


def read_wav_info(path: str | Path) -> WavInfo:
    """Read the format of a WAV file without loading its samples."""
    with Path(path).open("rb") as source:
        return _parse(source, load=False)[0]


def _decode(info: WavInfo, data: bytes) -> list[float]:
    bits = info.bits_per_sample
    if info.sample_format == "float":
        values = array("f" if bits == 32 else "d")
        values.frombytes(data)
        if _BIG_ENDIAN:
            values.byteswap()
        # NaN and +-Infinity become silence, so the mix never turns to NaN.
        return [v if math.isfinite(v) else 0.0 for v in values]
    if bits == 8:
        return [(b - 128) / 128 for b in data]
    if bits == 24:
        wide = bytearray(len(data) // 3 * 4)
        wide[1::4], wide[2::4], wide[3::4] = data[0::3], data[1::3], data[2::3]
        data, bits = bytes(wide), 32
    values = array("h" if bits == 16 else "i")
    if values.itemsize * 8 != bits:
        raise ValueError(f"unsupported {bits}-bit PCM on this platform")
    values.frombytes(data)
    if _BIG_ENDIAN:
        values.byteswap()
    scale = 1 / (1 << (bits - 1))
    return [v * scale for v in values]


def _resample(samples: list[float], ratio: float) -> list[float]:
    """Linear interpolation; ratio is source frames per output frame."""
    count = len(samples)
    if count == 0:
        return []
    # Half-up rounding, the same as the browser's Math.floor(x + 0.5).
    size = max(1, int(math.floor(count / ratio + 0.5)))
    last = count - 1
    out = []
    for i in range(size):
        pos = i * ratio
        j = int(pos)
        if j >= last:
            out.append(samples[last])
        else:
            a = samples[j]
            out.append(a + (samples[j + 1] - a) * (pos - j))
    return out


def read_wav_stereo_f32(
    path: str | Path, target_rate: int = DEFAULT_SAMPLE_RATE
) -> tuple[array, array]:
    """Read a mono or stereo WAV file as float32 stereo at target_rate.

    Supports 8-, 16-, 24- and 32-bit PCM and 32- or 64-bit IEEE float. Mono
    is copied to both channels. Other rates are resampled linearly.
    """
    check_sample_rate(target_rate)
    with Path(path).open("rb") as source:
        info, data = _parse(source, load=True)
    samples = _decode(info, data)
    if info.channels == 2:
        left, right = samples[0::2], samples[1::2]
    else:
        left = right = samples
    if info.sample_rate != target_rate:
        ratio = info.sample_rate / target_rate
        left = _resample(left, ratio)
        right = left if info.channels == 1 else _resample(right, ratio)
    return array("f", left), array("f", right)


# WAV writing.


def soft_limit(value: float) -> float:
    """Pass values up to the knee and bend louder ones smoothly below 1.0."""
    size = abs(value)
    if size <= LIMIT_KNEE:
        return value
    room = 1 - LIMIT_KNEE
    bent = LIMIT_KNEE + room * math.tanh((size - LIMIT_KNEE) / room)
    return bent if value > 0 else -bent


def _quantize(samples: Sequence[float]) -> array:
    knee = LIMIT_KNEE
    return array(
        "h",
        [
            round(x * 32767) if -knee <= x <= knee else round(soft_limit(x) * 32767)
            for x in samples
        ],
    )


def encode_wav_stereo_i16(
    left: Sequence[float], right: Sequence[float], sample_rate: int = DEFAULT_SAMPLE_RATE
) -> bytes:
    """Return the bytes of a soft-limited 16-bit stereo PCM WAV file."""
    check_sample_rate(sample_rate)
    if len(left) != len(right):
        raise ValueError("left and right channels differ in length")
    frames = array("h", bytes(4 * len(left)))
    frames[0::2] = _quantize(left)
    frames[1::2] = _quantize(right)
    if _BIG_ENDIAN:
        frames.byteswap()
    body = frames.tobytes()
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(body), b"WAVE", b"fmt ", 16, _PCM, 2,
        sample_rate, sample_rate * 4, 4, 16, b"data", len(body),
    )
    return header + body


def write_wav_stereo_i16(
    path: str | Path,
    left: Sequence[float],
    right: Sequence[float],
    sample_rate: int = DEFAULT_SAMPLE_RATE,
) -> None:
    """Write soft-limited 16-bit stereo PCM. Loud mixes bend, never wrap."""
    replace_bytes(path, encode_wav_stereo_i16(left, right, sample_rate))


# Timing.


@dataclass(frozen=True)
class Timing:
    """Constant-tempo tick to sample mapping with integer rounding."""

    ppq: int
    tempo_us: int
    sample_rate: int

    @property
    def step(self) -> int:
        return max(1, self.ppq // 4)

    def sample(self, tick: int) -> int:
        return tick * self.sample_rate * self.tempo_us // (1_000_000 * self.ppq)

    def tick(self, sample: int) -> int:
        return sample * 1_000_000 * self.ppq // (self.sample_rate * self.tempo_us)

    def seconds(self, tick: int) -> float:
        return tick * self.tempo_us / (1_000_000 * self.ppq)


# MIDI synthesis.

_TABLE_BITS = 12
_TABLE_SIZE = 1 << _TABLE_BITS
_TABLE_MASK = _TABLE_SIZE - 1
_PARTIALS = (1.0, 0.42, 0.24, 0.13, 0.07, 0.04)


def _wavetable() -> list[float]:
    table = [
        sum(
            level * math.sin(2 * math.pi * (number + 1) * i / _TABLE_SIZE)
            for number, level in enumerate(_PARTIALS)
        )
        for i in range(_TABLE_SIZE)
    ]
    peak = max(abs(v) for v in table)
    return [v / peak for v in table]


_TABLE = _wavetable()


class _Curves:
    """Per-track control values: CC7, CC10, CC11 and pitch bend."""

    _KEYS = {7: "volume", 10: "pan", 11: "expression"}
    DEFAULTS = {"volume": 127, "pan": 64, "expression": 127, "bend": 0}

    def __init__(self, controls: Iterable[ControlEvent]) -> None:
        points: dict[tuple[str, str], list[tuple[int, int]]] = {}
        for control in controls:
            key = "bend" if control.kind == "pitch_bend" else self._KEYS.get(control.controller)
            if key is not None:
                points.setdefault((control.track, key), []).append((control.tick, control.value))
        self._points = {
            key: ([t for t, _ in pairs], [v for _, v in pairs])
            for key, pairs in ((k, sorted(p, key=lambda item: item[0])) for k, p in points.items())
        }

    def value(self, track: str, key: str, tick: int) -> int:
        found = self._points.get((track, key))
        if found is None:
            return self.DEFAULTS[key]
        index = bisect_right(found[0], tick)
        return found[1][index - 1] if index else self.DEFAULTS[key]

    def gains(self, track: str, tick: int) -> tuple[float, float]:
        """Equal-power pan times volume and expression; centre is unity."""
        level = self.value(track, "volume", tick) * self.value(track, "expression", tick) / 16129
        angle = self.value(track, "pan", tick) / 127 * math.pi / 2
        return level * math.cos(angle) * math.sqrt(2), level * math.sin(angle) * math.sqrt(2)


def _noise(seed: int, count: int) -> list[float]:
    stream = mulberry32(seed)
    return [next(stream) / 2147483648.0 - 1.0 for _ in range(count)]


def _highpass(samples: list[float]) -> list[float]:
    previous = 0.0
    out = []
    for value in samples:
        out.append(value - previous)
        previous = value
    return out


def _drum_kind(pitch: int) -> str:
    if pitch in (35, 36):
        return "kick"
    if pitch in (38, 40):
        return "snare"
    if pitch == 39:
        return "clap"
    if pitch in (42, 44, 54):
        return "hat_closed"
    if pitch == 46:
        return "hat_open"
    if pitch in (41, 43, 45, 47, 48, 50):
        return "tom"
    if pitch in (49, 52, 55, 57):
        return "cymbal"
    if pitch in (51, 53, 59):
        return "ride"
    if pitch in (37, 56):
        return "rim"
    return "blip"


class _DrumKit:
    """Synthesized one-shots, cached per sample rate and pitch."""

    def __init__(self, sample_rate: int) -> None:
        self.rate = sample_rate
        self._cache: dict[int, list[float]] = {}

    def shot(self, pitch: int) -> list[float]:
        if pitch not in self._cache:
            self._cache[pitch] = self._make(_drum_kind(pitch), pitch)
        return self._cache[pitch]

    def _make(self, kind: str, pitch: int) -> list[float]:
        rate = self.rate
        exp, sin, tau = math.exp, math.sin, 2 * math.pi

        def length(seconds: float) -> int:
            return max(1, int(seconds * rate))

        if kind == "kick":
            n = length(0.35)
            phase, out = 0.0, []
            for i in range(n):
                t = i / rate
                phase += tau * (45 + 105 * exp(-t / 0.03)) / rate
                out.append(0.95 * sin(phase) * exp(-t / 0.12) + 0.2 * exp(-t / 0.002))
            return out
        if kind == "tom":
            n = length(0.35)
            base = 70 * 2 ** ((pitch - 41) / 12)
            phase, out = 0.0, []
            for i in range(n):
                t = i / rate
                phase += tau * base * (1 + 0.4 * exp(-t / 0.04)) / rate
                out.append(0.8 * sin(phase) * exp(-t / 0.16))
            return out
        if kind in ("snare", "clap"):
            n = length(0.25)
            noise = _highpass(_noise(0x5A3E if kind == "snare" else 0xC1A9, n))
            out = []
            for i in range(n):
                t = i / rate
                if kind == "snare":
                    body = 0.45 * sin(tau * 185 * t) * exp(-t / 0.05)
                    out.append(body + 0.55 * noise[i] * exp(-t / 0.07))
                else:
                    burst = max(exp(-((t - d) / 0.004) ** 2) for d in (0.0, 0.011, 0.022))
                    out.append(0.8 * noise[i] * max(burst, exp(-t / 0.06) * (t > 0.022)))
            return out
        if kind in ("hat_closed", "hat_open", "cymbal", "ride", "rim", "blip"):
            decay, seconds, seed, gain = {
                "hat_closed": (0.018, 0.08, 0x4A7C, 0.45),
                "hat_open": (0.14, 0.45, 0x4A7D, 0.4),
                "cymbal": (0.45, 1.2, 0xC7B1, 0.35),
                "ride": (0.3, 0.8, 0x91DE, 0.3),
                "rim": (0.012, 0.05, 0x217A, 0.5),
                "blip": (0.05, 0.15, 0xB119, 0.4),
            }[kind]
            n = length(seconds)
            noise = _highpass(_highpass(_noise(seed, n)))
            tone = {"ride": 3100.0, "rim": 1700.0, "blip": 440 * 2 ** ((pitch - 69) / 12)}.get(kind)
            out = []
            for i in range(n):
                t = i / rate
                value = noise[i] if tone is None else 0.5 * noise[i] + 0.6 * sin(tau * tone * t)
                out.append(gain * value * exp(-t / decay))
            return out
        raise AssertionError(kind)


def _targets(span: FxSpan, track: str, group: str, stem_target: str | None = None) -> bool:
    """Whether span reaches a sound on track. stem_target marks a stem overlay hit."""
    if span.group != group:
        return False
    if span.scope == "group":
        return True
    if stem_target is not None:
        return span.track == stem_target
    return not is_stem_target(span.track) and decode_midi_target(span.track) == track  # type: ignore[arg-type]


def _adsr(n: int, off: int, rate: int) -> float:
    attack, decay, sustain, release = 0.005 * rate, 0.12 * rate, 0.6, 0.08 * rate

    def held(m: int) -> float:
        if m < attack:
            return m / attack
        if m < attack + decay:
            return 1 - (1 - sustain) * (m - attack) / decay
        return sustain

    if n < off:
        return held(n)
    return held(off) * max(0.0, 1 - (n - off) / release)


def _mix(bus: list[float], start: int, values: Sequence[float], gain: float) -> None:
    end = min(len(bus), start + len(values))
    if end > start:
        bus[start:end] = [a + b * gain for a, b in zip(bus[start:end], values)]


class _Synth:
    BLOCK = 64

    def __init__(
        self,
        timing: Timing,
        controls: Iterable[ControlEvent],
        groups: Mapping[str, str],
        spans: Sequence[FxSpan],
    ) -> None:
        self.timing = timing
        self.curves = _Curves(controls)
        self.groups = dict(groups)
        self.spans = spans
        self.kit = _DrumKit(timing.sample_rate)
        self.neutral = _Curves(())  # Stem overlay hits play at centre and full level.

    def group(self, note: NoteEvent) -> str:
        if note.track not in self.groups:
            self.groups[note.track] = default_track_group(note.track, [note.channel])
        return self.groups[note.track]

    def is_drum(self, note: NoteEvent) -> bool:
        return note.channel == PERCUSSION_CHANNEL or self.group(note) == "percussion"

    def tail(self, note: NoteEvent) -> int:
        """Samples from the note start to the end of its sound."""
        rate = self.timing.sample_rate
        if self.is_drum(note):
            return len(self.kit.shot(note.pitch))
        start = self.timing.sample(note.start_tick)
        end = self.timing.sample(note.start_tick + note.duration_tick)
        return max(1, end - start) + int(0.08 * rate) + 1

    def mute_cut(self, note: NoteEvent, group: str) -> int | None:
        """Samples from the note start to the first later Mute that targets it, or None.

        Mute wins on audio: a drum tail or a melodic release never rings
        into a Mute span that starts after the note.
        """
        cut = None
        start = self.timing.sample(note.start_tick)
        for span in self.spans:
            if (
                _targets(span, note.track, group)
                and EFFECTS[span.effect]["stem_dsp_mode"] == "gain_ramp_silence"
                and note.start_tick < span.start_tick
            ):
                here = self.timing.sample(span.start_tick) - start
                cut = here if cut is None else min(cut, here)
        return cut

    def render(self, notes: Iterable[NoteEvent], left: list[float], right: list[float]) -> None:
        for note in notes:
            if self.is_drum(note):
                self._drum(note, left, right)
            else:
                self._tone(note, left, right)

    def render_overlay(self, notes: Iterable[NoteEvent], left: list[float], right: list[float]) -> None:
        """Render stem overlay hits; each note's track is its "stem:<id>" target."""
        for note in notes:
            self._drum(note, left, right, stem_target=note.track)

    def _drum(
        self, note: NoteEvent, left: list[float], right: list[float], *, stem_target: str | None = None
    ) -> None:
        timing, rate = self.timing, self.timing.sample_rate
        shot = self.kit.shot(note.pitch)
        start = timing.sample(note.start_tick)
        cut = len(shot)
        group = "percussion" if stem_target is not None else self.group(note)
        # Mute and the short gate also choke drum tails, so mute wins on audio too.
        for span in self.spans:
            if not _targets(span, note.track, group, stem_target):
                continue
            mode = EFFECTS[span.effect]["stem_dsp_mode"]
            if mode == "gain_ramp_silence" and note.start_tick < span.start_tick:
                cut = min(cut, timing.sample(span.start_tick) - start)
            elif mode == "envelope_gate" and span.start_tick <= note.start_tick < span.end_tick:
                gate_ms = EFFECTS[span.effect]["params"]["stem_gate_ms"]
                cut = min(cut, int(gate_ms * rate / 1000))
        if cut <= 0:
            return
        values = shot[:cut]
        if cut < len(shot):
            fade = min(cut, max(1, int(0.004 * rate)))
            values[cut - fade :] = [
                v * (fade - i) / fade for i, v in enumerate(values[cut - fade :])
            ]
        curves = self.curves if stem_target is None else self.neutral
        gl, gr = curves.gains(note.track, note.start_tick)
        level = MIDI_BUS_GAIN * note.velocity / 127
        _mix(left, start, values, gl * level)
        _mix(right, start, values, gr * level)

    def _tone(self, note: NoteEvent, left: list[float], right: list[float]) -> None:
        timing, rate = self.timing, self.timing.sample_rate
        start = timing.sample(note.start_tick)
        off = max(1, timing.sample(note.start_tick + note.duration_tick) - start)
        stop = min(len(left), start + self.tail(note))
        # A later Mute cuts the release with a linear fade that reaches zero
        # at the Mute start, like the drum choke.
        cut = self.mute_cut(note, self.group(note))
        fade = max(1, int(MUTE_FADE_SEC * rate))
        if cut is not None:
            if cut <= 0:
                return
            stop = min(stop, start + cut)

        def envelope(n: int) -> float:
            value = _adsr(n, off, rate)
            if cut is not None and n > cut - fade:
                value *= max(0.0, (cut - n) / fade)
            return value

        base = 440 * 2 ** ((note.pitch - 69) / 12) * _TABLE_SIZE / rate
        level = MIDI_BUS_GAIN * 0.22 * note.velocity / 127
        table, mask = _TABLE, _TABLE_MASK
        phase = 0.0
        for b0 in range(start, stop, self.BLOCK):
            b1 = min(stop, b0 + self.BLOCK)
            count = b1 - b0
            tick = timing.tick(b0)
            bend = self.curves.value(note.track, "bend", tick)
            inc = base * 2 ** (bend / 8192 * PITCH_BEND_RANGE / 12)
            e0 = envelope(b0 - start) * level
            de = (envelope(b1 - start) * level - e0) / count
            segment = [table[int(phase + k * inc) & mask] * (e0 + k * de) for k in range(count)]
            phase = (phase + count * inc) % _TABLE_SIZE
            gl, gr = self.curves.gains(note.track, tick)
            left[b0:b1] = [a + s * gl for a, s in zip(left[b0:b1], segment)]
            right[b0:b1] = [a + s * gr for a, s in zip(right[b0:b1], segment)]


# Stem DSP.

# Stage order for stem processing. Mute runs last so it always wins.
_STEM_STAGES = {
    "ring_buffer_loop": 0,
    "transient_slice": 0,
    "retrigger_gate": 0,
    "beat_slice_shuffle": 0,
    "resample_pitch_shift": 1,
    "pitch_glide_up": 1,
    "pitch_glide_down": 1,
    "envelope_gate": 2,
    "attack_swell": 2,
    "step_pan": 3,
    "lfo_pan_sweep": 3,
    "gain_ramp_silence": 9,
}
# Overlays never change the stem audio: render_mix plays their drum hits
# (punch_fx.evaluate_stem_overlay_notes). Follow and Random leap need MIDI.
STEM_NO_OP_MODES = frozenset({"midi_only", "synth_fill_overlay", "synth_hat_overlay"})
assert {e["stem_dsp_mode"] for e in EFFECTS.values()} == set(_STEM_STAGES) | STEM_NO_OP_MODES


@dataclass(frozen=True)
class StemAudio:
    stem_id: str
    name: str
    group: str
    left: Sequence[float]
    right: Sequence[float]

    def targeted_by(self, span: FxSpan, midi_tracks: Iterable[str] = ()) -> bool:
        """Group spans of the stem's group, or a single-track span naming it.

        The workbench names a stem "stem:<stem_id>". A bare stem id or file
        stem from older logs still matches, unless it is also the name of a
        MIDI track in midi_tracks: then it means that track only, so MIDI
        "Bass" and the WAV stem "Bass" never hit each other.
        """
        if span.group != self.group:
            return False
        if span.scope == "group":
            return True
        # Any "midi:" target means a MIDI track: an escaped one, or a legacy
        # bare track literally named "midi:<x>".
        if isinstance(span.track, str) and span.track.startswith(MIDI_TARGET_PREFIX):
            return False
        if is_stem_target(span.track):
            return span.track == STEM_TARGET_PREFIX + self.stem_id
        return span.track in (self.stem_id, self.name) and span.track not in set(midi_tracks)


class _Window:
    """One FX span on a stem: sample bounds and sixteenth-note cells."""

    def __init__(self, span: FxSpan, timing: Timing, size: int) -> None:
        self.span = span
        self.rate = timing.sample_rate
        self.a = min(size, timing.sample(span.start_tick))
        self.b = min(size, timing.sample(span.end_tick))
        self.step_samples = max(1, timing.sample(span.start_tick + timing.step) - timing.sample(span.start_tick))
        step = timing.step
        ticks = [span.start_tick]
        first = -(-span.start_tick // step)
        ticks += [k * step for k in range(first, -(-span.end_tick // step)) if k * step > span.start_tick]
        ticks.append(span.end_tick)
        # (absolute sixteenth index, start, end) relative to a.
        self.cells: list[tuple[int, int, int]] = []
        for t0, t1 in zip(ticks, ticks[1:]):
            c0 = min(size, timing.sample(t0)) - self.a
            c1 = min(size, timing.sample(t1)) - self.a
            if c1 > c0:
                self.cells.append((t0 // step, c0, c1))
        self.timing = timing

    @property
    def size(self) -> int:
        return self.b - self.a

    def ms(self, value: float) -> int:
        return max(1, int(value * self.rate / 1000))


def _fade_edges(values: list[float], samples: int) -> list[float]:
    n = len(values)
    fade = min(samples, n // 2)
    for i in range(fade):
        gain = (i + 1) / (fade + 1)
        values[i] *= gain
        values[n - 1 - i] *= gain
    return values


def _loop(src: Sequence[float], w: _Window) -> list[float]:
    window_ticks = min(
        EFFECTS[w.span.effect]["params"]["window_sixteenths"] * w.timing.step,
        w.span.end_tick - w.span.start_tick,
    )
    length = max(1, min(w.timing.sample(w.span.start_tick + window_ticks) - w.a, len(src) - w.a))
    loop = _fade_edges(list(src[w.a : w.a + length]), w.ms(1.5))
    if not loop:
        return [0.0] * w.size
    return [loop[i % len(loop)] for i in range(w.size)]


def _chop(src: Sequence[float], w: _Window) -> list[float]:
    accents = EFFECTS[w.span.effect]["params"]["accent_percent"]
    piece = list(src[w.a : w.a + w.step_samples])
    out = [0.0] * w.size
    for k, c0, c1 in w.cells:
        n = min(c1 - c0, len(piece))
        gain = accents[k % len(accents)] / 100
        out[c0 : c0 + n] = [
            v * gain * (1 - i / (c1 - c0)) ** 2 for i, v in enumerate(piece[:n])
        ]
    return out


def _stutter(src: Sequence[float], w: _Window) -> list[float]:
    divisor = EFFECTS[w.span.effect]["params"]["gate_divisor"]
    out = [0.0] * w.size
    for _, c0, c1 in w.cells:
        n = max(1, w.step_samples // divisor)
        n = min(n, c1 - c0)
        out[c0 : c0 + n] = _fade_edges(list(src[w.a + c0 : w.a + c0 + n]), w.ms(1))
    return out


def _shuffle(src: Sequence[float], w: _Window) -> list[float]:
    out = [0.0] * w.size
    cells = w.cells
    for k, c0, c1 in cells:
        pick = cells[next(mulberry32(w.span.seed ^ k)) % len(cells)]
        piece = list(src[w.a + pick[1] : w.a + pick[1] + (c1 - c0)])
        out[c0 : c0 + len(piece)] = _fade_edges(piece, w.ms(1.5))
    return out


def _grains(src: Sequence[float], w: _Window, ratio_at) -> list[float]:
    """Overlap-add Hann grains read at a pitch ratio; length is unchanged."""
    grain = max(16, w.ms(40) // 2 * 2)
    hop = grain // 2
    window = [0.5 - 0.5 * math.cos(2 * math.pi * k / grain) for k in range(grain)]
    out = [0.0] * w.size
    last = len(src) - 1
    for g in range(-hop, w.size, hop):
        ratio = ratio_at(max(0, g + hop))
        origin = w.a + g
        for k in range(max(0, -g), min(grain, w.size - g)):
            pos = origin + k * ratio
            j = int(pos)
            if j < 0 or j >= last:
                continue
            value = src[j] + (src[j + 1] - src[j]) * (pos - j)
            out[g + k] += value * window[k]
    return out


def _octave(src: Sequence[float], w: _Window) -> list[float]:
    ratio = 2 ** (EFFECTS[w.span.effect]["params"]["semitones"] / 12)
    return _grains(src, w, lambda i: ratio)


def _glide(src: Sequence[float], w: _Window) -> list[float]:
    target = EFFECTS[w.span.effect]["params"]["bend_target"]
    sign = -1 if target < 0 else 1
    size = max(1, w.size)
    return _grains(src, w, lambda i: 2 ** (sign * PITCH_BEND_RANGE * min(i, size) / size / 12))


def _short(src: Sequence[float], w: _Window) -> list[float]:
    gate = w.ms(EFFECTS[w.span.effect]["params"]["stem_gate_ms"])
    out = [0.0] * w.size
    fade = w.ms(3)
    for _, c0, c1 in w.cells:
        n = min(gate + fade, c1 - c0)
        piece = list(src[w.a + c0 : w.a + c0 + n])
        for i in range(max(0, n - fade), n):
            piece[i] *= (n - i) / (fade + 1)
        out[c0 : c0 + n] = piece
    return out


def _swell(src: Sequence[float], w: _Window) -> list[float]:
    start = EFFECTS[w.span.effect]["params"]["velocity_start_percent"] / 100
    size = max(1, w.size)
    return [v * (start + (1 - start) * i / size) for i, v in enumerate(src[w.a : w.b])]


def _balance(value: float) -> tuple[float, float]:
    position = max(-1.0, min(1.0, (value - 64) / 63))
    return (1.0 if position <= 0 else 1 - position), (1.0 if position >= 0 else 1 + position)


def _pan_gains(w: _Window) -> tuple[list[float], list[float]]:
    params = EFFECTS[w.span.effect]["params"]
    left, right = [1.0] * w.size, [1.0] * w.size
    if w.span.effect.endswith("pan_alternate"):
        values = params["values"]
        previous = (1.0, 1.0)
        ramp = w.ms(3)
        for k, c0, c1 in w.cells:
            target = _balance(values[k % len(values)])
            for i in range(c0, c1):
                x = min(1.0, (i - c0 + 1) / ramp)
                left[i] = previous[0] + (target[0] - previous[0]) * x
                right[i] = previous[1] + (target[1] - previous[1]) * x
            previous = target
        return left, right
    period, low, high = params["period_sixteenths"], params["min"], params["max"]
    half = period / 2
    origin = w.span.start_tick / w.timing.step
    for i in range(w.size):
        position = (origin + i / w.step_samples + period / 4) % period
        height = position if position <= half else period - position
        left[i], right[i] = _balance(low + (high - low) * height / half)
    return left, right


_STEM_OPS = {
    "ring_buffer_loop": _loop,
    "transient_slice": _chop,
    "retrigger_gate": _stutter,
    "beat_slice_shuffle": _shuffle,
    "resample_pitch_shift": _octave,
    "pitch_glide_up": _glide,
    "pitch_glide_down": _glide,
    "envelope_gate": _short,
    "attack_swell": _swell,
}


def _blend(old: Sequence[float], new: list[float], fade: int) -> list[float]:
    """Crossfade from the old signal into new at the start and back at the end."""
    n = len(new)
    fade = min(fade, n // 2)
    for i in range(fade):
        x = (i + 1) / (fade + 1)
        new[i] = old[i] + (new[i] - old[i]) * x
        j = n - 1 - i
        new[j] = old[j] + (new[j] - old[j]) * x
    return new


def apply_stem_fx(
    stem: StemAudio, spans: Iterable[FxSpan], timing: Timing, midi_tracks: Iterable[str] = ()
) -> tuple[list[float], list[float]]:
    """Process one stem through the FX spans that target it.

    midi_tracks are the session's MIDI track names; see StemAudio.targeted_by.

    Spans run by stage (time, pitch, gate, pan, mute), then in span order.
    Mute runs last with 5 ms ramps, so it wins over every other stem effect.
    Follow, Random leap and the overlay effects leave stem audio unchanged.
    """
    left, right = list(stem.left), list(stem.right)
    size = len(left)
    midi = frozenset(midi_tracks)
    active = sorted(
        (
            span
            for span in spans
            if stem.targeted_by(span, midi) and EFFECTS[span.effect]["stem_dsp_mode"] in _STEM_STAGES
        ),
        key=lambda s: (_STEM_STAGES[EFFECTS[s.effect]["stem_dsp_mode"]], span_order_key(s)),
    )
    for span in active:
        w = _Window(span, timing, size)
        if w.size <= 0:
            continue
        mode = EFFECTS[span.effect]["stem_dsp_mode"]
        if mode == "gain_ramp_silence":
            ramp = w.ms(5)
            for channel in (left, right):
                for i in range(w.a, min(size, w.b + ramp)):
                    if i < w.a + ramp and i < w.b:
                        channel[i] *= 1 - (i - w.a + 1) / ramp
                    elif i < w.b:
                        channel[i] = 0.0
                    else:
                        channel[i] *= (i - w.b + 1) / (ramp + 1)
            continue
        if mode in ("step_pan", "lfo_pan_sweep"):
            gl, gr = _pan_gains(w)
            new_l = [v * g for v, g in zip(left[w.a : w.b], gl)]
            new_r = [v * g for v, g in zip(right[w.a : w.b], gr)]
        else:
            op = _STEM_OPS[mode]
            new_l, new_r = op(left, w), op(right, w)
        fade = w.ms(2)
        left[w.a : w.b] = _blend(left[w.a : w.b], new_l, fade)
        right[w.a : w.b] = _blend(right[w.a : w.b], new_r, fade)
    return left, right


# Mixing.


@dataclass(frozen=True)
class RenderResult:
    left: list[float]
    right: list[float]
    sample_rate: int

    @property
    def frames(self) -> int:
        return len(self.left)

    @property
    def duration_sec(self) -> float:
        return self.frames / self.sample_rate


def render_mix(
    performance: BakedPerformance,
    *,
    tempo_us: int,
    fx_spans: Iterable[FxSpan] = (),
    track_groups: Mapping[str, str] | None = None,
    controls: Iterable[ControlEvent] = (),
    stems: Iterable[StemAudio] = (),
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    min_ticks: int = 0,
) -> RenderResult:
    """Mix synthesized baked MIDI with FX-processed stems.

    controls are source controls that play under the baked controls.
    The render runs to the last sound, the longest stem or min_ticks.
    """
    check_sample_rate(sample_rate)
    timing = Timing(performance.ppq, tempo_us, sample_rate)
    spans = list(fx_spans)
    synth = _Synth(timing, [*controls, *performance.controls], track_groups or {}, spans)
    stems = list(stems)
    # Kick-snare fill and Hat groove aimed at a percussion stem play drum hits.
    overlay = evaluate_stem_overlay_notes(spans, {stem.stem_id: stem.group for stem in stems}, performance.ppq)
    length = timing.sample(max(0, min_ticks))
    for note in performance.notes:
        length = max(length, timing.sample(note.start_tick) + synth.tail(note))
    for note in overlay:
        length = max(length, timing.sample(note.start_tick) + len(synth.kit.shot(note.pitch)))
    for stem in stems:
        length = max(length, len(stem.left))
    left, right = [0.0] * length, [0.0] * length
    synth.render(performance.notes, left, right)
    synth.render_overlay(overlay, left, right)
    midi_tracks = frozenset(
        [*(track_groups or {}), *(n.track for n in performance.notes), *(c.track for c in performance.controls)]
    )
    for stem in stems:
        stem_left, stem_right = apply_stem_fx(stem, spans, timing, midi_tracks)
        _mix(left, 0, stem_left, 1.0)
        _mix(right, 0, stem_right, 1.0)
    return RenderResult(left, right, sample_rate)


def render_wav(path: str | Path, result: RenderResult) -> dict[str, object]:
    """Write a render atomically and return its summary, including the SHA-256."""
    data = encode_wav_stereo_i16(result.left, result.right, result.sample_rate)
    replace_bytes(path, data)
    return {
        "duration_sec": round(result.duration_sec, 6),
        "sample_rate": result.sample_rate,
        "channels": 2,
        "frames": result.frames,
        "sha256": hashlib.sha256(data).hexdigest(),
    }
