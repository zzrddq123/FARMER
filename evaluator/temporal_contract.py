"""GO ontology and canonical document encoding for temporal evaluation."""

from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict, deque
from pathlib import Path
from typing import Any

ROOTS = {"F": "GO:0003674", "P": "GO:0008150", "C": "GO:0005575"}
NAMESPACES = {
    "molecular_function": "F",
    "biological_process": "P",
    "cellular_component": "C",
}
ASPECT_NAMES = {value: key for key, value in NAMESPACES.items()}
GO_ID = re.compile(r"^GO:\d{7}$")


def canonical_bytes(value: Any) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def with_hash(value: dict[str, Any]) -> dict[str, Any]:
    output = dict(value)
    output["canonicalHash"] = hashlib.sha256(canonical_bytes(output)).hexdigest()
    return output


class Ontology:
    def __init__(self, path: Path):
        self.path = path
        self.data_version = ""
        self.namespace: dict[str, str] = {}
        self.parents: dict[str, set[str]] = defaultdict(set)
        self.alt_to_id: dict[str, str] = {}
        self._ancestor_cache: dict[str, frozenset[str]] = {}
        self._parse()

    def _parse(self) -> None:
        header = True
        stanza: dict[str, list[str]] = defaultdict(list)

        def flush() -> None:
            if not stanza or stanza.get("is_obsolete") == ["true"]:
                stanza.clear()
                return
            identifiers = stanza.get("id", [])
            namespaces = stanza.get("namespace", [])
            if len(identifiers) != 1 or len(namespaces) != 1:
                stanza.clear()
                return
            go_id = identifiers[0].split()[0]
            aspect = NAMESPACES.get(namespaces[0])
            if not GO_ID.fullmatch(go_id) or aspect is None:
                stanza.clear()
                return
            self.namespace[go_id] = aspect
            for value in stanza.get("alt_id", []):
                alt = value.split()[0]
                if GO_ID.fullmatch(alt):
                    self.alt_to_id[alt] = go_id
            for value in stanza.get("is_a", []):
                parent = value.split()[0]
                if GO_ID.fullmatch(parent):
                    self.parents[go_id].add(parent)
            for value in stanza.get("relationship", []):
                match = re.match(r"part_of\s+(GO:\d{7})(?:\s|$)", value)
                if match:
                    self.parents[go_id].add(match.group(1))
            stanza.clear()

        for raw in self.path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if header:
                if line.startswith("data-version:"):
                    self.data_version = line.split(":", 1)[1].strip()
                if line == "[Term]":
                    header = False
                else:
                    continue
            if line.startswith("["):
                flush()
                if line != "[Term]":
                    stanza["is_obsolete"] = ["true"]
                continue
            if not line or line.startswith("!"):
                continue
            separator = line.find(":")
            if separator > 0:
                stanza[line[:separator]].append(line[separator + 1 :].strip())
        flush()
        if not self.data_version or not self.namespace:
            raise ValueError(f"invalid GO ontology: {self.path}")
        for child, parents in list(self.parents.items()):
            child_aspect = self.namespace.get(child)
            self.parents[child] = {
                parent for parent in parents if self.namespace.get(parent) == child_aspect
            }

    def canonical(self, go_id: str) -> str | None:
        value = self.alt_to_id.get(go_id, go_id)
        return value if value in self.namespace else None

    def ancestors(self, go_id: str) -> frozenset[str]:
        canonical = self.canonical(go_id)
        if canonical is None:
            return frozenset()
        cached = self._ancestor_cache.get(canonical)
        if cached is not None:
            return cached
        found = {canonical}
        queue = deque([canonical])
        while queue:
            current = queue.popleft()
            for parent in self.parents.get(current, set()):
                if parent not in found:
                    found.add(parent)
                    queue.append(parent)
        value = frozenset(found)
        self._ancestor_cache[canonical] = value
        return value
