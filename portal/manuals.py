"""Search Hyundai's published UK IONIQ 5 N manual index."""

from __future__ import annotations

import json
import re
import threading
from typing import Any
from urllib.request import urlopen

from .store import Store

MANUAL_URL = "https://ownersmanual.hyundai.com/full_webhelp/NE1N/2025/en_UK/"
CACHE_KEY = "manual_ne1n_2025_en_uk_v1"
TOPIC_PATH = re.compile(r"[\w-]+\.html(?:#[\w.:-]+)?", re.ASCII)
WHEEL_FASTENER = re.compile(r"\b(?:wheel|lug) (?:bolts?|nuts?)\b(?: tightening(?= torque\b))?")


def _words(text: str) -> list[str]:
    return re.findall(r"[^\W_]+", text.casefold())


def _download_index(name: str) -> dict[str, Any]:
    with urlopen(f"{MANUAL_URL}data/{name}.json", timeout=8) as response:
        source = response.read(4_000_001).decode("utf-8-sig").strip()
    prefix = f"var {name} ="
    if len(source) > 4_000_000 or not source.startswith(prefix):
        raise ValueError(f"Invalid Hyundai manual index: {name}")
    index = json.loads(source[len(prefix):].removesuffix(";"))
    if not isinstance(index, dict):
        raise ValueError(f"Invalid Hyundai manual index: {name}")
    return index


def _topics(nodes: dict, text: dict, section: str = ""):
    for key, (title, path, children) in nodes.items():
        if TOPIC_PATH.fullmatch(path):
            yield {"title": title, "section": section, "path": path,
                   "text": " ".join(_words(" ".join(text.get(key, []))))}
        if isinstance(children, dict):
            yield from _topics(children, text, title)


class ManualSearch:
    def __init__(self, store: Store):
        self._store = store
        self._lock = threading.Lock()

    def search(self, query: str) -> list[dict[str, str]]:
        phrase = WHEEL_FASTENER.sub("wheel nut", " ".join(_words(query)))
        if not phrase:
            return []
        with self._lock:
            topics = self._store.cache_get(CACHE_KEY, None)
            if topics is None:
                topics = list(_topics(_download_index("tocData"), _download_index("searchData")))
                if not topics:
                    raise ValueError("Hyundai returned an empty manual index")
                self._store.cache_put(CACHE_KEY, topics)

        terms = set(phrase.split())
        matches = []
        for topic in topics:
            title = WHEEL_FASTENER.sub("wheel nut", " ".join(_words(topic["title"])))
            title_words = set(title.split())
            body = WHEEL_FASTENER.sub("wheel nut", topic["text"])
            if not terms <= title_words.union(body.split()):
                continue
            score = 12 * len(terms & title_words)
            if f" {phrase} " in f" {title} ":
                score += 30
            score += 3 * min(f" {body} ".count(f" {phrase} "), 5)
            matches.append((score, topic))
        matches.sort(key=lambda match: match[0], reverse=True)
        return [
            {"title": topic["title"], "section": topic["section"], "url": MANUAL_URL + topic["path"]}
            for _, topic in matches[:20]
        ]
