"""Regenerate src/music_lab/data/punch_fx_golden.json from synthetic cases.

Run: PYTHONPATH=src python3 scripts/gen_punch_fx_golden.py
The Python tests and the browser engine tests both check these vectors.
"""

import json
import sys
from dataclasses import asdict
from pathlib import Path

from music_lab.edit_log import FxSpan, NoteEvent
from music_lab.fx_spec import EFFECTS
from music_lab.punch_fx import evaluate_punch_fx, mulberry32, mulberry32_float

TARGET = Path(__file__).resolve().parent.parent / "src/music_lab/data/punch_fx_golden.json"
SEEDS = [0, 1, 42, 1234, 0xDEADBEEF, 0xFFFFFFFF]


def fixture(ppq: int = 480) -> list[NoteEvent]:
    """Two bars of synthetic drums, bass and keys."""
    step = ppq // 4
    notes = []
    for i in range(32):
        tick = i * step
        if i % 4 == 0:
            notes.append(NoteEvent(f"kick{i}", 36, tick, step // 2, 110, 9, "Drums"))
        if i % 8 == 4:
            notes.append(NoteEvent(f"snare{i}", 38, tick, step // 2, 100, 9, "Drums"))
        if i % 2 == 0:
            notes.append(NoteEvent(f"hat{i}", 42, tick, step // 4, 70 + i % 3 * 10, 9, "Drums"))
    for i, pitch in enumerate([40, 40, 43, 45, 40, 47, 45, 43]):
        notes.append(NoteEvent(f"bass{i}", pitch, i * ppq, ppq - step, 95 - i * 3, 1, "Bass"))
    for i, chord in enumerate([(60, 64, 67), (62, 65, 69), (64, 67, 71), (65, 69, 72)]):
        for pitch in chord:
            notes.append(NoteEvent(f"keys{i}-{pitch}", pitch, i * 2 * ppq, 2 * ppq - 20, 72 + i * 8, 0, "Keys"))
    return notes


def span(fx_id: str, effect: str, start: int, end: int, seed: int = 1234, track: str | None = None) -> FxSpan:
    group = EFFECTS[effect]["group"]
    return FxSpan(fx_id, effect, group, "track" if track else "group", start, end, seed, track)


FIXTURES = {
    "two_bars_480": fixture(),
    "two_bars_96": fixture(96),
    "no_drums_480": [n for n in fixture() if n.track != "Drums"],
}


def cases() -> list[tuple[str, int, str, list[FxSpan]]]:
    base = "two_bars_480"
    out = [("no_spans", 480, base, [])]
    for effect in EFFECTS:
        # Off-grid start and end exercise the absolute sixteenth grid.
        out.append((f"effect_{effect}", 480, base, [span("fx", effect, 1000, 2900)]))
    out += [
        ("track_scope_perc_chop", 480, base, [span("fx", "perc_chop", 960, 1920, track="Drums")]),
        ("track_scope_mel_stutter", 480, base, [span("fx", "mel_stutter", 500, 1700, track="Bass")]),
        ("track_scope_mel_ramp_up", 480, base, [span("fx", "mel_ramp_up", 0, 960, track="Keys")]),
        (
            "stack_percussion",
            480,
            base,
            [
                span("a", "perc_hat_groove", 1920, 3840, seed=7),
                span("b", "perc_repeat_2", 1920, 3840),
                span("c", "perc_octave_up", 2400, 3360),
                span("d", "perc_soft_attack", 1920, 3840),
            ],
        ),
        (
            "stack_melodic",
            480,
            base,
            [
                span("a", "mel_stutter", 960, 2880),
                span("b", "mel_random_leap", 960, 2880, seed=99),
                span("c", "mel_ramp_down", 960, 1920),
                span("d", "mel_pan_sweep", 960, 2880),
            ],
        ),
        (
            "mute_priority_percussion",
            480,
            base,
            [
                span("fill", "perc_kick_snare_fill", 960, 3840, seed=5),
                span("hats", "perc_hat_groove", 960, 3840, seed=6),
                span("mute", "perc_mute", 1920, 2880),
            ],
        ),
        (
            "mute_priority_melodic",
            480,
            base,
            [
                span("loop", "mel_repeat_3", 900, 3000),
                span("mute", "mel_mute", 1500, 2100),
                span("mute-keys", "mel_mute", 3000, 3500, track="Keys"),
            ],
        ),
        (
            "follow_pair",
            480,
            base,
            [span("pf", "perc_follow", 0, 3840), span("mf", "mel_follow", 1920, 3840)],
        ),
        (
            "back_to_back_controls",
            480,
            base,
            [
                span("pan1", "perc_pan_alternate", 0, 960),
                span("pan2", "perc_pan_alternate", 960, 1920, track="Drums"),
                span("swell", "mel_soft_attack", 0, 960, track="Keys"),
                span("swell2", "mel_soft_attack", 960, 1440, track="Keys"),
            ],
        ),
        (
            "generated_track_without_drums",
            480,
            "no_drums_480",
            [span("hats", "perc_hat_groove", 0, 960, seed=3), span("chop", "perc_chop", 0, 960)],
        ),
        (
            # A percussion generator aimed at a melodic track makes no notes,
            # so a group Mute still silences every percussion note.
            "track_scope_generator_group_mismatch_and_mute",
            480,
            base,
            [
                span("hats", "perc_hat_groove", 0, 1920, seed=3, track="Bass"),
                span("fill", "perc_kick_snare_fill", 0, 1920, seed=4, track="Keys"),
                span("follow", "perc_follow", 0, 1920, track="Bass"),
                span("pan", "perc_pan_alternate", 0, 960, track="Keys"),
                span("mute", "perc_mute", 960, 1920),
            ],
        ),
        (
            # "stem:<id>" spans target WAV stems only: no MIDI note or control changes.
            "stem_targets_skip_midi",
            480,
            base,
            [
                span("chop", "perc_chop", 0, 960, track="stem:drums"),
                span("hats", "perc_hat_groove", 0, 960, seed=3, track="stem:drums"),
                span("sweep", "mel_pan_sweep", 0, 960, track="stem:bass"),
                span("mute", "mel_mute", 960, 1920, track="stem:bass"),
            ],
        ),
        (
            # A generator on a new track name still creates a percussion track.
            "track_scope_generator_new_track",
            480,
            base,
            [span("hats", "perc_hat_groove", 0, 960, seed=3, track="Perc 2")],
        ),
        (
            "ppq_96",
            96,
            "two_bars_96",
            [
                span("r", "perc_repeat_3", 100, 500),
                span("k", "perc_random_kit", 0, 768, seed=0xFFFFFFFF),
                span("s", "mel_short", 0, 384),
            ],
        ),
    ]
    return out


def build() -> dict[str, object]:
    prng = []
    for seed in SEEDS:
        stream = mulberry32(seed)
        values = [next(stream) for _ in range(8)]
        prng.append({"seed": seed, "uint32": values, "float": [mulberry32_float(v) for v in values]})
    vectors = []
    for name, ppq, notes, spans in cases():
        baked = evaluate_punch_fx(FIXTURES[notes], spans, None, ppq)
        vectors.append(
            {
                "name": name,
                "ppq": ppq,
                "track_groups": {},
                "fixture": notes,
                "fx_spans": [item.to_dict() for item in spans],
                "expected": {
                    "notes": [asdict(note) for note in baked.notes],
                    "controls": [control.to_dict() for control in baked.controls],
                    "digest": baked.digest,
                },
            }
        )
    return {
        "schema": "music-lab.punch-fx-golden",
        "version": 1,
        "spec_version": 1,
        "prng": prng,
        "fixtures": {name: [asdict(n) for n in notes] for name, notes in FIXTURES.items()},
        "cases": vectors,
    }


def _render(value: object, indent: str = "") -> str:
    """Pretty JSON with each flat event object kept on one line."""
    inner = indent + " "
    if isinstance(value, dict) and any(isinstance(v, (dict, list)) for v in value.values()):
        items = [f"{inner}{json.dumps(k)}: {_render(value[k], inner)}" for k in sorted(value)]
        return "{\n" + ",\n".join(items) + "\n" + indent + "}"
    if isinstance(value, list) and any(isinstance(v, (dict, list)) for v in value):
        items = [inner + _render(item, inner) for item in value]
        return "[\n" + ",\n".join(items) + "\n" + indent + "]"
    return json.dumps(value, sort_keys=True, separators=(", ", ": "), ensure_ascii=False)


def render() -> str:
    return _render(build()) + "\n"


if __name__ == "__main__":
    if sys.argv[1:] == ["--check"]:
        sys.exit(0 if TARGET.read_text(encoding="utf-8") == render() else 1)
    TARGET.write_text(render(), encoding="utf-8")
