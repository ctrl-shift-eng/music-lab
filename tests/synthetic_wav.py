"""Synthetic WAV bytes for tests. No media files live in the repository."""

import struct

RATE = 8000


def wav_bytes(frames, *, rate=RATE, channels=1, bits=16, code=1, extensible=False):
    """Build a WAV file from interleaved float samples in [-1, 1]."""
    if code == 3:
        data = struct.pack(f"<{len(frames)}{'f' if bits == 32 else 'd'}", *frames)
    elif bits == 16:
        data = struct.pack(f"<{len(frames)}h", *(round(v * 32767) for v in frames))
    elif bits == 24:
        data = b"".join(round(v * 8388607).to_bytes(3, "little", signed=True) for v in frames)
    elif bits == 32:
        data = struct.pack(f"<{len(frames)}i", *(round(v * 2147483647) for v in frames))
    else:
        data = bytes(round(v * 127) + 128 for v in frames)
    align = channels * bits // 8
    if extensible:
        guid_tail = b"\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
        fmt = struct.pack("<HHIIHHHHI", 0xFFFE, channels, rate, rate * align, align, bits, 22, bits, 0)
        fmt += struct.pack("<H", code) + guid_tail
    else:
        fmt = struct.pack("<HHIIHH", code, channels, rate, rate * align, align, bits)
    junk = b"LIST" + struct.pack("<I", 3) + b"abc\x00"  # Odd chunk with a pad byte.
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt + junk
    body += b"data" + struct.pack("<I", len(data)) + data
    return b"RIFF" + struct.pack("<I", len(body)) + body
