"""The shared Punch-in FX catalog, loaded from data/punch_fx_spec.json."""

import json
from importlib.resources import files
from types import MappingProxyType
from typing import Any

SPEC: dict[str, Any] = json.loads(
    files("music_lab").joinpath("data", "punch_fx_spec.json").read_text(encoding="utf-8")
)
GROUPS: tuple[str, ...] = tuple(SPEC["groups"])
SCOPES: tuple[str, ...] = tuple(SPEC["scopes"])
EFFECTS: MappingProxyType[str, dict[str, Any]] = MappingProxyType(
    {effect["id"]: effect for effect in SPEC["effects"]}
)
