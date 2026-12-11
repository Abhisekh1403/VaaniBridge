from __future__ import annotations

import re

_CONS = {
    "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n",
    "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
    "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
    "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
    "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
    "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh",
    "ष": "sh", "स": "s", "ह": "h", "ळ": "l",
    "क़": "q", "ख़": "kh", "ग़": "gh", "ज़": "z", "फ़": "f", "ड़": "r", "ढ़": "rh", "य़": "y",
}
_NUKTA_BASE = {"क": "क़", "ख": "ख़", "ग": "ग़", "ज": "ज़", "फ": "फ़", "ड": "ड़", "ढ": "ढ़", "य": "य़"}
_VOWELS = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo", "ऋ": "ri",
    "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e",
}
_MATRAS = {
    "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo", "ृ": "ri",
    "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॅ": "e",
}
_VIRAMA, _NUKTA = "्", "़"
_NASAL = {"ं", "ँ"}
_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")
_WORD = re.compile(r"[ऀ-ॿ]+")


def _syllables(word: str) -> list[dict]:
    """Split a word into units: {'c': consonant roman or '', 'v': vowel roman or None (inherent), 'end': str}."""
    units: list[dict] = []
    i = 0
    while i < len(word):
        ch = word[i]
        if i + 1 < len(word) and word[i + 1] == _NUKTA and ch in _NUKTA_BASE:
            ch = _NUKTA_BASE[ch]
            i += 1
        if ch in _CONS:
            units.append({"c": _CONS[ch], "v": None, "end": ""})
        elif ch in _VOWELS:
            units.append({"c": "", "v": _VOWELS[ch], "end": ""})
        elif ch in _MATRAS and units:
            units[-1]["v"] = _MATRAS[ch]
        elif ch == _VIRAMA and units:
            units[-1]["v"] = ""
        elif ch in _NASAL and units:
            units[-1]["end"] += "n"
        elif ch == "ः" and units:
            units[-1]["end"] += "h"
        i += 1
    return units


def _word(word: str) -> str:
    units = _syllables(word)
    n = len(units)
    # inherent "a" for consonants without an explicit vowel
    vowel = [u["v"] if u["v"] is not None else "a" for u in units]
    inherent = [u["v"] is None and u["c"] != "" for u in units]
    if n > 1 and inherent[-1] and not units[-1]["end"]:
        vowel[-1] = ""  # कल -> kal, समय -> samay
    # medial schwa deletion, right to left: V C[a] C V -> drop the a (समझना -> samajhna)
    for i in range(n - 2, 0, -1):
        if (inherent[i] and vowel[i] == "a" and not units[i]["end"]
                and vowel[i - 1] != "" and units[i + 1]["c"] and vowel[i + 1] != ""):
            vowel[i] = ""
    out = "".join(u["c"] + vowel[k] + u["end"] for k, u in enumerate(units))
    # nasal before p/b/m reads as m (संबंध -> sambandh)
    out = re.sub(r"n(?=[pbm])", "m", out)
    # final long vowels read better short in English voices: जाएगा -> jaayega, नहीं -> nahin
    out = re.sub(r"aa$", "a", out)
    out = re.sub(r"ee(n?)$", r"i\1", out)
    return out


def romanize(text: str) -> str:
    text = text.translate(_DIGITS).replace("।", ".").replace("॥", ".")
    return _WORD.sub(lambda m: _word(m.group(0)), text)


class StreamingRomanizer:
    """Romanize streamed text without splitting a word across two chunks."""

    def __init__(self) -> None:
        self._pending = ""

    def push(self, chunk: str) -> str:
        self._pending += chunk
        cut = max(self._pending.rfind(" "), self._pending.rfind("\n"))
        if cut < 0:
            return ""
        ready, self._pending = self._pending[: cut + 1], self._pending[cut + 1:]
        return romanize(ready)

    def flush(self) -> str:
        ready, self._pending = self._pending, ""
        return romanize(ready)
