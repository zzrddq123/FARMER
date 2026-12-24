"""Match an experimental PDB assembly to all Cα coordinates of a frozen hit."""
import gzip
import hashlib
import io
from itertools import product
import json
import math
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
import urllib.request

from alphafold_archive import downloads

TARGET = re.compile(r"([A-Za-z0-9]{4})-assembly([1-9]\d*)_([A-Za-z0-9]+(?:-\d+)?)")
MAX_GZIP = 32 * 1024 * 1024
MAX_PDB = 128 * 1024 * 1024
BACKBONE = {"N", "CA", "C", "O"}
MAX_CA_ERROR = 0.004


def _chains(text):
    """Keep models, author chains and insertion codes distinct."""
    model = 1
    parents, chains = {}, {}
    for line in text.splitlines():
        if line.startswith("MODRES"):
            parents[line[16], line[18:23], line[12:15]] = line[24:27]
        if line.startswith("MODEL "):
            model = int(line[10:14])
        if not line.startswith(("ATOM  ", "HETATM")):
            continue
        chain, key, name = line[21], line[22:27], line[17:20]
        # Foldseek stores selenomethionine as MET. Other modifications must
        # have an explicit parent annotation at this particular residue.
        parent = parents.get((chain, key, name), "MET" if name == "MSE" else None)
        if line.startswith("HETATM") and not parent:
            continue
        if parent:
            line = "ATOM  " + line[6:17] + parent + line[20:]
        residues = chains.setdefault((model, chain), {})
        residues.setdefault(key, []).append(line)
    return chains


def _conformers(lines, name):
    """Each conformer consists of shared atoms plus exactly one altLoc."""
    options = {}
    labels = {line[16] for line in lines} - {" "}
    for label in sorted(labels or {" "}, key=lambda code: (code != "A", code)):
        group = [line for line in lines if line[16] in (" ", label)]
        atoms = {line[12:16].strip(): line for line in group}
        if not BACKBONE.issubset(atoms) or len(atoms) != len(group):
            continue
        if any(line[17:20] != name for line in group):
            continue
        try:
            point = tuple(float(atoms["CA"][x:x+8]) for x in (30, 38, 46))
        except ValueError:
            continue
        if not all(map(math.isfinite, point)):
            continue
        # When Cα is shared by side-chain alternatives, favour A deterministically.
        options.setdefault(point, group)
    return options


def _fit(source, target):
    """Proper rigid transform only. A reflection must not pass as an assembly."""
    import numpy as np

    centered = source - source.mean(0)
    if np.linalg.matrix_rank(centered) < 2:
        return None
    u, _, vt = np.linalg.svd(centered.T @ (target - target.mean(0)))
    if np.linalg.det(u @ vt) < 0:
        u[:, -1] *= -1
    rotation = u @ vt
    return rotation, target.mean(0) - source.mean(0) @ rotation


def _frames(options, frozen):
    """Align unambiguous residues first, with a three-anchor fallback."""
    import numpy as np

    fixed = [i for i, row in enumerate(options) if len(row) == 1]
    if len(fixed) >= 3:
        frame = _fit(np.array([next(iter(options[i])) for i in fixed]), frozen[fixed])
        if frame is not None:
            yield frame

    # Some models have alternate positions throughout the chain. Try only
    # the labels at three widely spaced anchors, not all chain combinations.
    a = np.linalg.norm(frozen - frozen.mean(0), axis=1).argmax()
    offsets = frozen - frozen[a]
    b = np.linalg.norm(offsets, axis=1).argmax()
    c = np.linalg.norm(np.cross(offsets, offsets[b]), axis=1).argmax()
    target = frozen[[a, b, c]]
    lengths = np.linalg.norm(target - np.roll(target, 1, axis=0), axis=1)
    for anchors in product(options[a], options[b], options[c]):
        source = np.array(anchors)
        distances = np.linalg.norm(source - np.roll(source, 1, axis=0), axis=1)
        if np.any(np.abs(distances - lengths) >= 2 * MAX_CA_ERROR):
            continue
        frame = _fit(source, target)
        if frame is not None:
            yield frame


def _selections(options, frozen):
    """Choose whole residues in a common frame, including the default selection."""
    import numpy as np

    points = [next(iter(row)) for row in options]
    yield points
    ambiguous = [i for i, row in enumerate(options) if len(row) > 1]
    if not ambiguous:
        return
    for rotation, shift in _frames(options, frozen):
        expected = (frozen - shift) @ rotation.T
        selected = points.copy()
        for i in ambiguous:
            selected[i] = min(options[i], key=lambda xyz: np.linalg.norm(xyz - expected[i]))
        if selected != points:
            yield selected


def _match(text, target_ca):
    import numpy as np

    if len(target_ca) < 3:
        raise ValueError("Too few frozen residues to determine a rigid transform")
    names = [name for name, _ in target_ca.values()]
    frozen = np.array([point for _, point in target_ca.values()])
    best = None
    for (model, chain), residues in _chains(text).items():
        # Only count residues represented by a Cα in the experimental model.
        groups = [lines for lines in residues.values() if any(l[12:16].strip() == "CA" for l in lines)]
        if len(groups) != len(frozen):
            continue
        options = [_conformers(lines, name) for lines, name in zip(groups, names)]
        if not all(options):
            continue
        for points in _selections(options, frozen):
            source = np.array(points)
            fit = _fit(source, frozen)
            if fit is None:
                continue
            rotation, shift = fit
            errors = np.linalg.norm(source @ rotation + shift - frozen, axis=1)
            rmsd = float(np.sqrt(np.mean(errors**2)))
            if not (rmsd < 0.002 and errors.max() < MAX_CA_ERROR):
                continue
            if best is None or rmsd < best[0]:
                selected = [row[point] for row, point in zip(options, points)]
                best = rmsd, float(errors.max()), model, chain, selected, rotation, shift
            break
    if best is None:
        raise ValueError("No complete PDB backbone matches the frozen sequence and Cα geometry")
    rmsd, maximum, model, chain, groups, rotation, shift = best
    lines = []
    for number, group in zip(target_ca, groups, strict=True):
        for line in group:
            xyz = np.array([float(line[x:x+8]) for x in (30, 38, 46)]) @ rotation + shift
            columns = "".join(f"{value:8.3f}" for value in xyz)
            if not np.isfinite(xyz).all() or len(columns) != 24:
                raise ValueError("Invalid transformed PDB coordinate")
            lines.append(f"{line[:16]} {line[17:21]}A{number:4d} {line[27:30]}{columns}{line[54:]}")
    return "\n".join(lines) + "\n", {
        "sourceModel": model, "sourceAuthChain": chain, "sequenceIdentical": True,
        "residueCount": len(target_ca), "frozenCaFitRmsdAngstrom": rmsd,
        "frozenCaMaxErrorAngstrom": maximum,
    }


def cache_verified(path, payload):
    """Publish complete bytes atomically. A read-only shared cache is optional."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
            try:
                temp.write(payload)
                temp.flush()
                os.replace(temp.name, path)
            finally:
                Path(temp.name).unlink(missing_ok=True)
        return True
    except OSError:
        return False


def restore_backbone(target, target_ca, assets, cache_dir):
    """Return a verified full-atom PDB in the frozen frame and its source URL."""
    match = TARGET.fullmatch(target)
    if not match:
        raise ValueError("Unsupported frozen PDB assembly target")
    pdb, assembly, label = match.groups()
    url = f"https://files.rcsb.org/download/{pdb.upper()}.pdb{assembly}.gz"
    cache = Path(cache_dir) / (target + ".pdb.gz")
    cached = cache.is_file()
    if cached:
        with cache.open("rb") as stream:
            packed = stream.read(MAX_GZIP + 1)
    else:
        with downloads.request(cache), urllib.request.urlopen(url, timeout=15) as stream:
            packed = stream.read(MAX_GZIP + 1)
    if not 0 < len(packed) <= MAX_GZIP:
        raise ValueError("Unexpected compressed assembly size")
    with gzip.GzipFile(fileobj=io.BytesIO(packed)) as stream:
        raw = stream.read(MAX_PDB + 1)
    if not 0 < len(raw) <= MAX_PDB:
        raise ValueError("Unexpected PDB assembly size")
    text, provenance = _match(raw.decode("ascii"), target_ca)
    if not cached:
        # Publish only an assembly that passed the chain and geometry checks.
        cache_verified(cache, packed)
    path = assets / (target + "_backbone_in_frozen_frame.pdb")
    path.write_text(text)
    provenance.update(target=target, labelChain=label, coordinateUrl=url,
                      downloadSha256=hashlib.sha256(packed).hexdigest(),
                      restoredBackboneSha256=hashlib.sha256(path.read_bytes()).hexdigest())
    (assets / "pdb_backbone_provenance.json").write_text(json.dumps(provenance, indent=2))
    return path, url
