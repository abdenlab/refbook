"""Books: each a book.toml in catalog/books/<book>/, naming the sources it draws on.

A book is the corpus its editions are made from: one assembly, every release, with its add-ons (sequences from
other assemblies, or in none). A source can serve several books.
"""

from __future__ import annotations

import json
import tomllib
from dataclasses import dataclass
from pathlib import Path

from . import Refused
from .layers import Release
from .sources import Source


@dataclass(frozen=True)
class Book:
    name: str
    sources: tuple[str, ...]                 # every source the book reads
    assembly: str = ""                       # the assembly's name: GRCh38
    releases: tuple[str, ...] = ()           # its assembly's releases, p0 first (NCBI assembly sources)
    addons: tuple[str, ...] = ()             # other assemblies it draws on (members, AGPs; no regions)
    region_quirks: tuple[tuple[int, str, str], ...] = ()   # (release, region, root): known report disagreements
    hardmask_grc: dict | None = None         # source, file, par_root (see the book's book.toml)
    aliases: tuple[dict, ...] = ()           # where names come from beyond the reports (see aliases.py)
    checks: dict | None = None               # analysis_set (source, file), stream (see checks.py)
    structure_archive: str = ""              # where releases without a structure tree have it (see book.toml)
    agp_revisions: tuple[tuple[int, str], ...] = ()  # (release, root): AGP layouts known to change
    unstructured: tuple[str, ...] = ()       # releases with no assembly structure published anywhere (book.toml)
    derived_masks: tuple[dict, ...] = ()     # mask layers read from a published masked file (see book.toml)
    bed_masks: tuple[dict, ...] = ()         # mask layers read from a published BED (or one in an archive), by an edition's names


def load(books_dir: Path, sources: dict[str, Source]) -> dict[str, Book]:
    """Every book, by name, in name order; refuses a book that names an undeclared source."""
    out = {}
    for path in sorted(books_dir.glob("*/book.toml")):
        b = tomllib.loads(path.read_text())
        if b["name"] != path.parent.name:
            raise Refused(f"{path}: the book is named {b['name']}, its directory {path.parent.name}")
        unknown = [s for s in b["sources"] if s not in sources]
        if unknown:
            raise Refused(f"{b['name']}: sources not declared in sources.toml: {unknown}")
        for key in ("releases", "addons"):
            stray = [s for s in b.get(key, []) if s not in b["sources"]]
            if stray:
                raise Refused(f"{b['name']}: {key} not among its sources: {stray}")
        if b.get("hardmask_grc") and b["hardmask_grc"]["source"] not in b["sources"]:
            raise Refused(f"{b['name']}: hardmask_grc's source is not among its sources")
        archive = b.get("structure_archive", "")
        if archive and archive not in b["sources"]:
            raise Refused(f"{b['name']}: structure_archive is not among its sources")
        for m in b.get("derived_masks", []):
            required, labelled = {"layer", "source", "file", "chromosomes", "why"}, {"labels", "labels_from"}
            if not required <= set(m) or set(m) - required not in (set(), labelled):
                raise Refused(f"{b['name']}: a derived mask has layer, source, file, chromosomes and why, and "
                              "optionally labels with labels_from")
            if m["source"] not in b["sources"]:
                raise Refused(f"{b['name']}: derived mask {m['layer']}: its source is not among the book's")
        for m in b.get("bed_masks", []):
            if set(m) - {"member"} != {"layer", "source", "file", "names", "why"}:
                raise Refused(f"{b['name']}: a BED mask has layer, source, file, names and why, and optionally "
                              "member (the BED's path in the archive `file`)")
            if m["source"] not in b["sources"]:
                raise Refused(f"{b['name']}: BED mask {m['layer']}: its source is not among the book's")
        layers_ = [m["layer"] for m in (*b.get("derived_masks", []), *b.get("bed_masks", []))]
        if len(set(layers_)) != len(layers_):
            raise Refused(f"{b['name']}: a mask layer is declared twice")
        unstructured = tuple(u["release"] for u in b.get("releases_without_structure", []))
        if set(unstructured) - set(b.get("releases", [])):
            raise Refused(f"{b['name']}: releases_without_structure not among its releases: {sorted(set(unstructured) - set(b['releases']))}")
        bare = [s for s in b.get("releases", []) if sources[s].ncbi_assembly and not sources[s].structure
                and s not in unstructured]
        if bare and not archive:
            raise Refused(f"{b['name']}: releases without an assembly structure, and no structure_archive: {bare}")
        out[b["name"]] = Book(b["name"], tuple(b["sources"]), b.get("assembly", ""),
                              tuple(b.get("releases", [])), tuple(b.get("addons", [])),
                              tuple((q["release"], q["region"], q["root"]) for q in b.get("region_quirks", [])),
                              b.get("hardmask_grc"), tuple(b.get("aliases", [])), b.get("checks"),
                              archive, tuple((q["release"], q["root"]) for q in b.get("agp_revisions", [])),
                              unstructured, tuple(b.get("derived_masks", [])), tuple(b.get("bed_masks", [])))
    return out


def sources_of(books: dict[str, Book], sources: dict[str, Source]) -> list[Source]:
    """The sources any book draws on, each once, in their order in sources.toml."""
    used = {s for b in books.values() for s in b.sources}
    return [s for name, s in sources.items() if name in used]


def releases(book: Book, sources: dict[str, Source], raw: Path) -> list[Release]:
    """The book's releases, p0 first, each numbered by its place and with where its assembly structure is."""
    archive = sources[book.structure_archive].base if book.structure_archive else ""
    return [Release.of(raw, sources[n].base,
                       archive if sources[n].ncbi_assembly and not sources[n].structure and n not in book.unstructured
                       else "", number=i, unstructured=n in book.unstructured)
            for i, n in enumerate(book.releases)]


def release_order(book: Book, sources: dict[str, Source], raw: Path) -> dict[str, int]:
    """Each release's name -> its number: its place among the book's releases."""
    return {r.name: r.number for r in releases(book, sources, raw)}


def recipes(books_dir: Path, book: str) -> list[dict]:
    """Every recipe of a book, from books/<book>/recipes/*.json (each holds a list); refuses a target named twice."""
    out = [r for p in sorted((books_dir / book / "recipes").glob("*.json"))
           for r in json.loads(p.read_text())["recipes"]]
    targets = [r["target"] for r in out]
    if len(targets) != len(set(targets)):
        raise Refused(f"{book}: a target is defined in more than one recipe")
    return out


def target_of(recipe: dict) -> str:
    """The raw path of the file a recipe is checked against: `observed_from`, else `published` (its URL)."""
    return recipe.get("observed_from", recipe["published"]).split("://", 1)[1]
