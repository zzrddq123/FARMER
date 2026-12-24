"""Draw query and donor intervals from the frozen Foldseek correspondence."""
from html import escape
import re

from report_geometry import frozen_pairs


REGION_CSS = """
.hit-region-navigator{min-width:0;padding:14px 16px 12px;margin:0 0 14px;background:#f8fafc;border:1px solid #dfe7ee;border-radius:9px}
.hit-region-heading{font-size:14px;font-weight:650;color:#36556b;margin-bottom:4px}
.hit-region-navigator svg{display:block;width:100%;height:auto;max-height:155px}
.hit-region-navigator p{font-size:12px;line-height:1.5;color:#667e8e;margin:2px 0 0;overflow-wrap:anywhere}
"""


def _positions(hit, full_length):
    """Map the one-based search sequence to positions in the full query."""
    domain = hit.get("query_domain_range")
    if not domain:
        if hit["query_length"] != full_length:
            raise ValueError("Full query and structure lengths differ without a residue map")
        return range(1, full_length + 1)
    positions = []
    for part in domain.split("_"):
        match = re.fullmatch(r"(\d+)-(\d+)", part)
        if not match:
            raise ValueError("Invalid query domain interval")
        start, end = map(int, match.groups())
        if not 1 <= start <= end <= full_length or (positions and start <= positions[-1]):
            raise ValueError("Query domain intervals overlap or fall outside the query")
        positions.extend(range(start, end + 1))
    if len(positions) != hit["query_length"]:
        raise ValueError("Query domain length disagrees with the frozen search")
    return positions


def _intervals(indices):
    """Group consecutive residues without filling gaps in either track."""
    start = end = indices[0]
    for position in indices[1:]:
        if position != end + 1:
            yield start, end
            start = position
        end = position
    yield start, end


def region_view(hit, bundle, data=None) -> str:
    """Render a shared residue scale, even when 3D coordinates are unavailable.

    The alignment is the source of the correspondence. When a ribbon is
    supplied, its colored residues must match the two tracks exactly.
    """
    full_length = bundle["protein"]["sequence_length"]
    hit_length = hit["target_length"]
    positions = _positions(hit, full_length)
    for side, length in (("query", len(positions)), ("target", hit_length)):
        start, end = hit[f"{side}_start"], hit[f"{side}_end"]
        sequence = hit[f"{side}_aligned"]
        if not 1 <= start <= end <= length or len(sequence.replace("-", "")) != end - start + 1:
            raise ValueError(f"Frozen {side} alignment disagrees with its residue range")
    if any(a == b == "-" for a, b in zip(hit["query_aligned"], hit["target_aligned"], strict=True)):
        raise ValueError("Frozen alignment contains a double gap")
    pairs = frozen_pairs(hit, positions)
    if not pairs:
        raise ValueError("Frozen alignment contains no matched residue pairs")
    query = [q for q, _ in pairs]
    target = [t for _, t in pairs]
    if data is not None and (data.get("queryMatched") != query or data.get("hitMatched") != target):
        raise ValueError("Ribbon residues disagree with the frozen alignment")

    left, width = 75, 590
    scale = width / max(full_length, hit_length)

    def x(position):
        return left + (position - 1) * scale

    svg = ['<svg viewBox="0 0 740 128" role="img" '
           'aria-label="Matched query and hit residue intervals on a shared residue scale">']
    for label, length, residues, y, color in (
        ("Query", full_length, query, 34, "#006ad4"),
        ("Hit", hit_length, target, 86, "#e54236"),
    ):
        svg.append(f'<text x="0" y="{y + 10}" font-size="13" fill="#4f687a">{label}</text>'
                   f'<rect x="{left}" y="{y}" width="{length * scale:.3f}" height="12" rx="3" fill="#e9eef2"/>')
        for start, end in _intervals(residues):
            svg.append(f'<rect x="{x(start):.3f}" y="{y}" width="{(end - start + 1) * scale:.3f}" '
                       f'height="12" fill="{color}" data-start="{start}" data-end="{end}">'
                       f'<title>{label} {start}–{end}</title></rect>')
        svg.append(f'<text x="{left}" y="{y + 29}" font-size="10" fill="#82919c">1</text>'
                   f'<text x="{left + length * scale:.3f}" y="{y + 29}" font-size="10" '
                   f'text-anchor="end" fill="#82919c">{length}</text>')
    for q, t in (pairs[0], pairs[-1]):
        svg.append(f'<path d="M{x(q):.3f} 47 L{x(t):.3f} 84" stroke="#bac7d2" stroke-width="1" fill="none"/>')
    svg.append("</svg>")
    caption = (f"Query {query[0]}–{query[-1]} / {full_length} aa · "
               f"Hit {target[0]}–{target[-1]} / {hit_length} aa · "
               f"{len(pairs)} matched residue {'pair' if len(pairs) == 1 else 'pairs'}")
    return (f'<div class="hit-region-navigator" data-region-evidence-id="{escape(hit["evidence_id"])}">'
            '<div class="hit-region-heading">Query–hit alignment regions</div>'
            f'{"".join(svg)}<p>{caption}</p></div>')
