// The app's data layer against the repository's build (or REFBOOK_CATALOG),
// served over HTTP with Range support as a static host serves a release.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as rb from "@abdenlab/refbook";
import { catalogHandler } from "../server/catalog.ts";
import { Blocks } from "../src/data/blocks.ts";
import { Catalog } from "../src/data/catalog.ts";
import { chromSizes, inOrder, ordered, sequenceDictionary } from "../src/data/exports.ts";
import { coordinateSystem, editions, IUPAC_TO_N, manifest, onSequence, padding, region, targetOrder, targets, verify } from "../src/data/editions.ts";
import { decodeRecipe, design, designTables, encodeRecipe, plainRecipe, rootPlaces } from "../src/data/design.ts";
import { bookFor, bookHref, books, editionHref, editorHref, familyOf, relations } from "../src/data/books.ts";
import { search, storedSequence } from "../src/data/sequences.ts";
import { aliasFile, aliasJson, distance, identifyTables, level2, matches, mine, pairs, parseHeader, renameAs, renameTo } from "../src/data/identify.ts";
import * as edit from "../src/data/recipeEdit.ts";
import { SHELVES, shelfOf } from "../src/data/shelves.ts";
import { measure, onMeasure } from "../src/data/meter.ts";

const dir = process.env.REFBOOK_CATALOG ?? fileURLToPath(new URL("../../catalog/output/build/catalog", import.meta.url));
const skip = existsSync(`${dir}/catalog.json`) ? false : "no build";
const wasm = new URL(import.meta.resolve("@abdenlab/refbook")).pathname.replace(/dist\/index\.js$/, "pkg/refbook_wasm_bg.wasm");
rb.initSync({ module: readFileSync(wasm) });

const server = createServer(catalogHandler(dir));
let cat: Catalog, blocks: Blocks;
const measured: Record<string, { requests: number; bytes: number }> = {};
onMeasure((action, t) => { measured[action] = t; });

before(async () => {
  if (skip) return;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cat = await Catalog.open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  blocks = await measure("open root_blocks", () => Blocks.open(cat));
});
after(() => server.close());

test("tables", { skip }, async () => {
  const fs = await editions(cat);
  assert.equal(fs.length, 45);  // GRCh37's 17, GRCh38's 14, T2T-CHM13's 14
  assert.equal((await targets(cat)).length, 56);
  assert.deepEqual(new Set(fs.map((f) => f.book)), new Set(["grch37", "grch38", "t2t-chm13"]));
  const noAlt = fs.find((f) => f.edition === "grch38-no-alt")!;
  const rows = await manifest(cat, "grch38-no-alt");
  assert.equal(rows.length, noAlt.n_sequences);
  assert.equal(rows.reduce((s, r) => s + r.length, 0), noAlt.total_length);
  // The manifest is the edition: its named sequence set digest is the edition's id.
  assert.equal(rb.namedSetDigest(rows.map((r) => r.name), rows.map((r) => r.sha512t24u)), noAlt.id);
  const doc = await cat.json(`collections/${noAlt.seqcol_digest}.json`);
  assert.equal(rb.seqcolDigests(doc.names, doc.lengths, doc.sequences).digest, noAlt.seqcol_digest);
  assert.equal(typeof rows[0].length, "number");
});

test("exports in a target's order", { skip }, async () => {
  const t = (await targets(cat)).find((t) => t.target === "UCSC_hg38.analysisSet")!;
  const rows = inOrder(await manifest(cat, t.edition), await targetOrder(cat, t.target));
  assert.equal(rb.seqcolDigests(rows.map((r) => r.name), rows.map((r) => r.length), rows.map((r) => r.sha512t24u)).digest, t.seqcol_digest);
  assert.match(chromSizes(rows), /^chr1\t248956422\n/);
  assert.match(sequenceDictionary(rows), /^@HD\tVN:1\.6\n@SQ\tSN:chr1\tLN:248956422\tM5:[0-9a-f]{32}\n/);
});

test("the two export orders: by name, and karyotypic by role", { skip }, async () => {
  const { places } = await designTables(cat, "grch38");
  const rows = await manifest(cat, "hs38dh");
  const byName = ordered(rows, "name", places).map((r) => r.name);
  assert.deepEqual(byName, [...byName].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  const k = ordered(rows, "karyotypic", places);
  assert.equal(k.length, rows.length);
  assert.deepEqual(k.slice(0, 25).map((r) => r.name),
    [...Array.from({ length: 22 }, (_, i) => `chr${i + 1}`), "chrX", "chrY", "chrM"]);
  // The blocks, in order: as GRC's own files have them.
  const block = (r: (typeof k)[number]) => {
    const p = places.get(r.root_id);
    return !p ? "ebv" : "rank" in p ? "hla" : p.primary ? p.role : "decoy";
  };
  const runs = k.map(block).filter((b, i, xs) => i === 0 || b !== xs[i - 1]);
  assert.deepEqual(runs, ["assembled-molecule", "unlocalized-scaffold", "unplaced-scaffold", "alt-scaffold", "ebv", "decoy", "hla"]);
  // Within a role: by chromosome, then accession.
  assert.deepEqual(k.slice(25, 29).map((r) => r.name), ["chr1_KI270706v1_random", "chr1_KI270707v1_random", "chr1_KI270708v1_random", "chr1_KI270709v1_random"]);
  assert.equal(k.at(-1)!.name, ordered(rows.filter((r) => r.name.startsWith("HLA-")), "karyotypic", places).at(-1)!.name);
  // The published GRC-style file has the same blocks.
  const t = (await targets(cat)).find((x) => x.target === "Broad_Homo_sapiens_assembly38")!;
  const pub = inOrder(rows, await targetOrder(cat, t.target)).map(block).filter((b, i, xs) => i === 0 || b !== xs[i - 1]);
  assert.deepEqual(pub, runs);
});

test("root_blocks: opening reads only the footer", { skip }, () => {
  assert.ok(measured["open root_blocks"].bytes < 3e6, `${measured["open root_blocks"].bytes} bytes`);
});

test("sequences built from roots match their digests", { skip }, async () => {
  const rows = await manifest(cat, "hs38dh");
  const smallest = (pred: (r: (typeof rows)[0]) => boolean) =>
    rows.filter((r) => pred(r) && blocks.hosts(r.root_id)).sort((a, b) => a.length - b.length)[0];
  const plainRow = rows.find((r) => r.name === "chrM")!;
  const masked = smallest((r) => r.operations.includes("hardmask_grc"));
  assert.ok(masked, "a hard-masked sequence");
  for (const row of [plainRow, masked]) assert.ok(await verify(cat, blocks, row), row.name);
  const iupac = (await manifest(cat, "hg38")).filter((r) => r.operations.includes(IUPAC_TO_N)).sort((a, b) => a.length - b.length)[0];
  assert.ok(await verify(cat, blocks, iupac), iupac.name);
});

test("a region is the same bases as the whole sequence there", { skip }, async () => {
  const row = (await manifest(cat, "hg38")).filter((r) => r.operations.includes(IUPAC_TO_N)).sort((a, b) => a.length - b.length)[0];
  const whole = (await region(cat, blocks, row, 0, row.length)).bases;
  for (const [s, e] of [[0, 10], [65530, 65600], [row.length - 100, row.length], [123_456, 123_456 + 70_000]]) {
    const r = await measure(`region ${s}`, () => region(cat, blocks, row, s, e));
    assert.deepEqual(r.bases, whole.slice(s, e), `${s}-${e}`);
  }
  const r = measured["region 65530"];
  assert.ok(r.requests <= 4 && r.bytes < 4e6, JSON.stringify(r));
});

test("padded and oriented rows: their digests, and any slice agrees with the whole", { skip }, async () => {
  // GRCh37's Ensembl toplevel pads its alts and patches; GENCODE 19 only turns the minus-strand ones around.
  for (const [edition, op] of [["ensembl-grch37-toplevel", "pad"], ["gencode-grch37-p13", "orient"]]) {
    const rows = (await manifest(cat, edition)).filter((r) => r.operations.includes(op));
    assert.ok(rows.length > 0, edition);
    const row = rows.sort((a, b) => a.length - b.length)[0];
    const p = (await padding(cat, row))!;
    assert.equal(p.before + p.root_length + p.after, row.length);
    if (op === "orient") assert.ok(p.reverse && p.before === 0 && p.after === 0);
    assert.ok(await verify(cat, blocks, row), `${edition} ${row.name}`);
    const whole = (await region(cat, blocks, row, 0, row.length)).bases;
    const at = p.before + Math.floor(p.root_length / 2);
    for (const [s, e] of [[0, 10], [Math.max(0, p.before - 5), p.before + 70], [at - 40, at + 40],
                          [row.length - 10, row.length]]) {
      const r = await region(cat, blocks, row, s, e);
      assert.deepEqual(r.bases, whole.subarray(s, e), `${edition} ${s}-${e}`);
      assert.equal(r.root.length, e - s);
    }
    assert.deepEqual(onSequence(p, [0, p.root_length]), [p.before, p.before + p.root_length]);
  }
});

test("books: each assembly's releases and editions, and an edition's address", { skip }, async () => {
  const bs = await books(cat);
  assert.deepEqual(bs.map((b) => [b.book, b.assembly, b.releases.length, b.releases[0], b.editions.length, b.targets.length]),
    [["grch37", "GRCh37", 14, "GRCh37", 17, 20], ["grch38", "GRCh38", 15, "GRCh38", 14, 18],
     ["t2t-chm13", "T2T-CHM13", 3, "T2T-CHM13v1.0", 14, 18]]);
  assert.equal(bs[0].releases.at(-1), "GRCh37.p13");
  assert.equal(editionHref("hs37d5", "1"), "#/catalog/books/GRCh37/edition/hs37d5/seq/1");
  assert.deepEqual([bookHref("grch38"), editorHref("grch38", new URLSearchParams({ from: "hg38" }))],
                   ["#/catalog/books/GRCh38", "#/editor/GRCh38?from=hg38"]);
  assert.deepEqual(["GRCh37", "grch37", "GRCH37", "hg19", undefined].map((s) => bookFor(s, bs)?.book),
                   ["grch37", "grch37", "grch37", undefined, undefined]);
  const fam = (e: string) => familyOf(e, bs.flatMap((b) => b.targets));
  // iGenomes only where nobody else publishes the edition.
  assert.deepEqual(["hs37d5", "hg19", "grch37-full", "gencode-grch37-p13", "ncbi-build37.1"].map(fam),
                   ["projects", "ucsc", "grc", "ensembl", "igenomes"]);
  // A book's places: its own assembly's members are primary; GRCh37's chr1 is a chromosome there.
  const places = await rootPlaces(cat, bs.find((b) => b.book === "grch37")!);
  assert.deepEqual(places.get("CM000663.1"), { primary: true, assembly: "GRCh37", role: "assembled-molecule",
                                               unit: "Primary Assembly", molecule: "1" });
});

test("relations: how an edition stands to the others of its book", { skip }, async () => {
  const rel = await relations(cat, "b37");
  const find = (o: string) => rel.find((r) => r.other === o);
  assert.deepEqual(find("hs37d5"), { kind: "within", other: "hs37d5", added: ["NC_007605", "hs37d5"] });
  assert.deepEqual(find("b37-ebv"), { kind: "within", other: "b37-ebv", added: ["NC_007605"] });
  assert.equal(rel[0].other, "b37-ebv");  // nearest first
  // The GRC's and UCSC's copies of the analysis set: the same sequences, named otherwise.
  const grc = (await relations(cat, "grch37-full")).find((r) => r.other === "hg19-p13-full-analysis-set")!;
  assert.equal(grc.kind, "renamed");
  // Ensembl's primary assembly and its iGenomes chromosomes: the same names and roots, but not a subset (Y differs?).
  for (const r of await relations(cat, "ensembl-grch37-primary")) assert.notEqual(r.other, "ensembl-grch37-primary");
});

test("sequences: a name across books, and a stored sequence", { skip }, async () => {
  const chr1 = await search(cat, "chr1");
  assert.ok(chr1.exact);
  assert.deepEqual(chr1.hits.map((h) => h.root_id), ["CM000663.1", "CM000663.2", "CP068277.2"]);
  assert.deepEqual(chr1.hits.map((h) => h.books.map((b) => b.book)), [["grch37"], ["grch38"], ["t2t-chm13"]]);
  // chrM: the Yoruba mitochondrion (hg19's), CHM13's own (T2T-CHM13's) and rCRS (in both GRC books).
  const chrM = await search(cat, "chrM");
  assert.deepEqual(chrM.hits.map((h) => h.root_id), ["AF347015.1", "CP068254.1", "J01415.2"]);
  assert.deepEqual(chrM.hits.find((h) => h.root_id === "J01415.2")!.books.map((b) => b.book), ["grch37", "grch38"]);
  // GL383518.1: a GRCh37 novel patch and a GRCh38 alt.
  const gl = (await search(cat, "GL383518.1")).hits[0];
  assert.deepEqual(gl.books.map((b) => [b.book, b.role]), [["grch37", "novel-patch"], ["grch38", "alt-scaffold"]]);
  // By digest, and the stored sequence's page: a padded patch belongs to the book whose placement pads it.
  const padded = gl.stored.find((s) => s.operations.includes("pad"))!;
  assert.equal(padded.book, "grch37");
  assert.deepEqual((await search(cat, padded.md5)).hits.map((h) => h.root_id), ["GL383518.1"]);
  const one = (await storedSequence(cat, padded.sha512t24u))!;
  assert.deepEqual(one.byBook.map(([b]) => b), ["grch37"]);
  assert.ok(one.byBook[0][1].some((u) => u.edition === "ensembl-grch37-toplevel"));
  assert.equal((await search(cat, "HSCHR1_1_CT")).exact, false);
});

test("pasted headers parse in every format", () => {
  assert.deepEqual(parseHeader("chr1\t10\t6\t10\t11\nchr2\t5\t30\t5\t6\n"),
    { format: "names and lengths", entries: [{ name: "chr1", length: 10 }, { name: "chr2", length: 5 }] });
  assert.deepEqual(parseHeader("chr1 248956422\n# comment\n").entries, [{ name: "chr1", length: 248956422 }]);
  assert.deepEqual(parseHeader("@HD\tVN:1.6\n@SQ\tSN:chr1\tLN:10\tM5:abc\tUR:x\n@SQ\tSN:chr2\tLN:5\n").entries,
    [{ name: "chr1", length: 10, md5: "abc" }, { name: "chr2", length: 5, md5: null }]);
  assert.deepEqual(parseHeader('##fileformat=VCFv4.2\n##contig=<ID=chr1,length=10,md5="abc">\n##contig=<ID=chrM>\n').entries,
    [{ name: "chr1", length: 10, md5: "abc" }, { name: "chrM", length: null, md5: null }]);
  const fa = parseHeader(">a desc\nACgt\nnN\n>b\nRY\n");
  assert.equal(fa.format, "FASTA");
  assert.deepEqual(fa.entries.map((e) => [e.name, e.length, e.md5, e.sq]),
    [["a", 6, ...rb.digests(new TextEncoder().encode("ACGTNN"))], ["b", 2, ...rb.digests(new TextEncoder().encode("RY"))]]);
  assert.equal(parseHeader("nothing here").format, "nothing recognized");
  const l2 = rb.seqcolLevel2(["chr1", "chr2"], [10, 5], ["SQ.a", "SQ.b"]);
  assert.deepEqual(parseHeader(JSON.stringify(l2)),
    { format: "seqcol (level 2)", entries: [{ name: "chr1", length: 10, sq: "SQ.a" }, { name: "chr2", length: 5, sq: "SQ.b" }] });
  assert.throws(() => parseHeader(JSON.stringify(rb.seqcolLevel1(["chr1"], [10], ["SQ.a"]))), /level-1/);
});

test("identify in the browser, like the catalog says", { skip }, async () => {
  const t = await identifyTables(cat);
  assert.ok(measured["identify tables"].bytes < 1e6, `${measured["identify tables"].bytes} bytes`);
  const rows = await manifest(cat, "hg38-analysis-set");
  const chr1 = rows.find((r) => r.name === "chr1")!;
  const [byMd5, byName, wrong] = rb.identifySequences(
    [{ name: "chr1", length: chr1.length, md5: chr1.md5 }, { name: "chr1", length: chr1.length }, { name: "chr1", length: 5 }], t);
  assert.deepEqual([byMd5.evidence, byMd5.sequence, byMd5.root_id, byMd5.operations], ["digest", chr1.sha512t24u, "CM000663.2", chr1.operations]);
  assert.ok(byMd5.editions.some((u) => u.edition === "hg38-analysis-set" && u.name === "chr1"));
  assert.deepEqual([byName.evidence, byName.root_id], ["name_and_length", "CM000663.2"]);
  assert.ok(byName.cognates.includes(chr1.sha512t24u));
  // chr1 names GRCh37's and GRCh38's roots, and T2T-CHM13 v1.0's and v1.1's (its editions call both chr1), so no
  // one expected length: only that none has length 5.
  assert.deepEqual(wrong.notes.map((x) => x.kind), ["no_root_of_this_length"]);
  assert.deepEqual([...(wrong.notes[0] as any).roots].sort(), ["CM000663.1", "CM000663.2", "CP068277.1", "CP068277.2"]);
});

test("two editions compared: seqcol's counts and refbook's pairs", { skip }, async () => {
  const [a, b] = await Promise.all([manifest(cat, "grch38-no-alt"), manifest(cat, "hg38-analysis-set")]);
  const c = rb.seqcolCompare(level2(a), level2(b));
  assert.equal(c.array_elements.a_and_b_count.names, 195);
  assert.equal(c.array_elements.a_and_b_count.sequences, 181);
  const p = pairs(a, b);
  const count = (k: string) => p.filter((x) => x.kind === k).length;
  assert.deepEqual([count("same"), count("operations"), count("different"), count("a_only"), count("b_only")], [181, 14, 0, 0, 0]);
  const renamed = pairs([{ ...a[0], name: "one" }], [a[0]]);
  assert.deepEqual(renamed.map((x) => x.kind), ["renamed"]);
});


test("a pasted list against the catalog: matched, ranked and renamed", { skip }, async () => {
  const t = await identifyTables(cat);
  const [nalt, set] = await Promise.all([manifest(cat, "grch38-no-alt"), manifest(cat, "hg38-analysis-set")]);
  const paste = (text: string) => { const h = parseHeader(text); return mine(h.entries, rb.identifySequences(h.entries, t)); };
  // A .dict with MD5s pins every sequence: exactly its edition, and 14 off from the one that differs only by IUPAC → N.
  const dict = paste(sequenceDictionary(nalt));
  assert.deepEqual(distance(matches(dict, nalt)), { off: 0, missing: 0, extra: 0, unsure: 0 });
  assert.deepEqual(distance(matches(dict, set)), { off: 14, missing: 14, extra: 0, unsure: 0 });
  // Names and lengths can't tell those two apart: both fit, every sequence unsure.
  const sizes = paste(chromSizes(nalt));
  assert.deepEqual(distance(matches(sizes, nalt)), { off: 0, missing: 0, extra: 0, unsure: 195 });
  assert.deepEqual(distance(matches(sizes, set)), { off: 0, missing: 0, extra: 0, unsure: 195 });
  // Renamed, found by root and length; an unknown name is only in the paste; a missing one only in the edition.
  const chr1 = nalt.find((r) => r.name === "chr1")!, chr2 = nalt.find((r) => r.name === "chr2")!;
  const ms = matches(paste(`1\t${chr1.length}\nchr2\t${chr2.length}\nphiX174\t5386\n`), nalt);
  const kinds = Object.groupBy(ms, (m) => m.kind);
  assert.deepEqual([kinds.renamed?.length, kinds.unsure?.length, kinds.a_only?.length, kinds.b_only?.length], [1, 1, 1, 193]);
  // Aliases: into a namespace by root, or into an edition's names by match.
  const few = paste(`1\t${chr1.length}\nchr2\t${chr2.length}\nphiX174\t5386\n`);
  const aliases = await cat.table("aliases.parquet");
  assert.equal(aliasFile(renameTo(few, "genbank", aliases)), "1\tCM000663.2\nchr2\tCM000664.2\n");
  const ens = await manifest(cat, "ensembl-grch38-primary");
  assert.equal(aliasFile(renameAs(matches(few, ens))), "1\t1\nchr2\t2\n");
  assert.deepEqual(renameAs(matches(few, ens)).at(-1), { from: "phiX174", to: null, how: "not in it", weak: false, kind: "none" });
  assert.deepEqual(JSON.parse(aliasJson(renameAs(matches(few, ens)))), { 1: "1", chr2: "2" });   // matched names only
  // Other names and other bases (hard-masked against IUPAC → N) still rename by root: every Ensembl primary sequence.
  const dh = paste(sequenceDictionary(await manifest(cat, "hs38dh")));
  assert.equal(renameAs(matches(dh, ens)).filter((r) => r.to !== null).length, ens.length);
});


test("every edition's recipe, compiled in the browser, is that edition", { skip }, async () => {
  const all = await editions(cat);
  for (const book of ["grch37", "grch38", "t2t-chm13"]) {
    const t = await designTables(cat, book, shelfOf(book).masks.map((m) => m.layer));
    assert.ok(measured["design tables"].bytes < 1e6, `${book}: ${measured["design tables"].bytes} bytes`);
    const fs = all.filter((f) => f.book === book);
    for (const f of fs) {
      const d = design(plainRecipe(JSON.parse(f.recipe)), t, fs);
      assert.deepEqual(d.novel, [], f.edition);
      assert.equal(d.id, f.id, f.edition);
      assert.equal(d.seqcolDigest, f.seqcol_digest, f.edition);
      assert.equal(d.equals, f.edition);
      const m = await manifest(cat, f.edition);
      assert.deepEqual(d.rows.map((r) => [r.name, r.root_id, r.operations, r.length, r.md5, r.sha512t24u]),
                       m.map((r) => [r.name, r.root_id, [...r.operations], r.length, r.md5, r.sha512t24u]), f.edition);
    }
  }
  const t = await designTables(cat, "grch38");
  const fs = all.filter((f) => f.book === "grch38");
  const r = plainRecipe(JSON.parse(fs[0].recipe));
  assert.deepEqual(decodeRecipe(encodeRecipe(r)), r);
  const old = { ...r, rename: { namespace: "genbank", by_role: { "assembled-molecule": "sequence" } } };
  assert.deepEqual(decodeRecipe(encodeRecipe(old)).rename, { namespace: "genbank", by_role: { "assembled-molecule": "grc" } });
  assert.deepEqual(design(old, t, fs).rows, design(decodeRecipe(encodeRecipe(old)), t, fs).rows);
  assert.throws(() => design({ ...r, mask: [{ layer: "nope", with: "N" }] }, t, fs), /nope/);
});


test("the form's edits rebuild published editions from scratch", { skip }, async () => {
  const t = await designTables(cat, "grch38", SHELVES.grch38.masks.map((m) => m.layer));
  const fs = await editions(cat);
  const shelf = SHELVES.grch38;
  const ctx = { hla: t.collections.get(edit.HLA)!, mito: "J01415.2" };
  const is = (r: ReturnType<typeof edit.fromScratch>) => design(r, t, fs).equals;
  assert.equal(t.start, "GCA_000001405.15");   // most of GRCh38's editions are of p0
  let r = edit.fromScratch(t.start);
  for (const role of ["unlocalized-scaffold", "unplaced-scaffold"]) r = edit.setRole(r, role, true);
  r = edit.setMask(edit.setEbv(r, true), "hardmask_grc", true);
  assert.equal(is(r), "grch38-no-alt");
  assert.equal(is(edit.setIupacToN(r, true)), "hg38-analysis-set");
  r = edit.setRole(r, "alt-scaffold", true);
  assert.equal(is(r), "grch38-full");
  r = edit.setDecoys(r, true);
  assert.equal(is(r), "grch38-full-hs38d1");
  const hla = shelf.guide.find((g) => g.goal === "HLA typing")!;
  assert.equal(hla.has(r, ctx), false);
  const dh = hla.set(r, true, ctx);
  assert.equal(hla.has(dh, ctx), true);
  assert.equal(is(dh), "hs38dh");
  assert.equal(is(edit.setMask(dh, "dragen_alt_mask_v1", true)), "hs38dh-dragen-alt-masked");
  // DRAGEN's later masks are layers no published file has written in.
  for (const v of ["dragen_ht_mask_v3", "dragen_ht_mask_v4"]) assert.equal(is(edit.setMask(dh, v, true)), null);
  // And back: each edit undoes, keeping the rest.
  assert.equal(is(edit.setHla(edit.setDecoys(dh, false), [], ctx.hla)), "grch38-full");
  assert.deepEqual(edit.hlaGroups(dh), edit.HLA_TYPING_GROUPS);
  assert.equal(edit.hlaKind(dh), "typing");
  assert.equal(edit.hlaKind(r), "none");
  assert.equal(edit.hlaKind(edit.setHla(r, ["A", "G"], ctx.hla)), "custom");
  assert.notEqual(design(edit.setHla(r, ["A", "G"], ctx.hla), t, fs).rows.length, 0);   // still compiles
  // Ensembl's names: GenBank by default, its own for chromosomes; IUPAC -> N.
  let e = edit.setNamespace(edit.setRelease(edit.fromScratch(t.start), "GCA_000001405.29"), "genbank");
  for (const role of ["unlocalized-scaffold", "unplaced-scaffold"]) e = edit.setRole(e, role, true);
  e = edit.setChromosomeNames(edit.setIupacToN(e, true), "grc");
  assert.equal(is(e), "ensembl-grch38-primary");
  assert.deepEqual(edit.others(dh), []);
  // Every goal toggles: on adds it, off takes it away, each the other's inverse here.
  for (const g of shelf.guide) {
    const on = g.set(dh, true, ctx), off = g.set(dh, false, ctx);
    assert.ok(g.has(on, ctx) && !g.has(off, ctx), g.goal);
    assert.equal(is(g.set(off, true, ctx)), is(on), g.goal);
  }
  const scratch = edit.fromScratch(t.start);
  const primaryGoal = shelf.guide[0];
  assert.equal(primaryGoal.has(scratch, ctx), false);
  assert.deepEqual(edit.primary(primaryGoal.set(scratch, true, ctx))!.roles, ["assembled-molecule", "unlocalized-scaffold", "unplaced-scaffold"]);
  const hg38p14 = JSON.parse(fs.find((f) => f.edition === "hg38-p14")!.recipe);
  assert.equal(edit.others(hg38p14).length, 1);   // the p13 fix patches, kept as JSON
  // Naming per group: EBV, decoys and HLA always get a rule, so any default namespace compiles.
  for (const ns of edit.NAMESPACES) {
    let x = edit.setNamespace(edit.fromScratch(t.start), ns);
    x = edit.setHla(edit.setDecoys(edit.setEbv(x, true), true), edit.HLA_TYPING_GROUPS, ctx.hla);
    const d = design(x, t, fs);
    assert.ok(d.rows.some((r) => r.name === (ns === "ucsc" ? "chrEBV" : edit.EBV)), ns);
    assert.ok(d.rows.some((r) => r.name === (ns === "ucsc" ? "chrUn_JTFH01000001v1_decoy" : "JTFH01000001.1")), ns);
    assert.ok(d.rows.some((r) => r.name === "HLA-A*01:01:01:01"), ns);
  }
  let named = edit.setRoleNames(dh, "unplaced-scaffold", "genbank");
  assert.equal(edit.roleNamespace(named, "unplaced-scaffold"), "genbank");
  assert.equal(edit.roleNamespace(named, "assembled-molecule"), "ucsc");
  assert.ok(design(named, t, fs).rows.some((r) => r.name === "KI270302.1"));
  assert.ok(design(named, t, fs).rows.some((r) => r.name === "chrUn_JTFH01000001v1_decoy"));   // the decoys keep their template
  named = edit.setRoleNames(named, "unplaced-scaffold", "ucsc");
  assert.equal(named.rename.by_role, undefined);   // the default again: no by_role
  const two = edit.setRoleNames(edit.setRoleNames(dh, "unplaced-scaffold", "genbank"), "alt-scaffold", "grc");
  assert.deepEqual(Object.keys(two.rename.by_role!).sort(), ["alt-scaffold", "unplaced-scaffold"]);
  assert.equal(is(edit.clearRoleNames(two)), "hs38dh");
  named = edit.setGroupTemplate(edit.setEbvName(dh, "EBV"), edit.HLA, "{name}");
  assert.ok(design(named, t, fs).rows.some((r) => r.name === "EBV"));
  assert.ok(design(named, t, fs).rows.some((r) => r.name === "A*01:01:01:01"));
  assert.deepEqual([edit.releaseLabel("GRCh38", "GRCh38", false), edit.releaseLabel("GRCh38.p14", "GRCh38", true),
                    edit.releaseLabel("GRCh38.p3", "GRCh38", false), edit.releaseLabel("T2T-CHM13v2.0", "T2T-CHM13", true)],
    ["p0 (original)", "p14 (latest)", "p3", "v2.0 (latest)"]);
  assert.equal(t.roleCounts.get("GCA_000001405.15")!.get("fix-patch") ?? 0, 0);
  assert.equal(t.roleCounts.get("GCA_000001405.29")!.get("fix-patch"), 164);
  // Filters: leaving out patches placed on scaffolds is Ensembl's toplevel recipe; on again, back to all.
  const top = JSON.parse(fs.find((f) => f.edition === "ensembl-grch38-toplevel")!.recipe);
  assert.deepEqual(edit.placedOn(top), ["chromosome"]);
  const all2 = edit.setPlacedOn(top, "scaffold", true);
  assert.equal(edit.primary(all2)!.placed_on, undefined);
  assert.equal(design(all2, t, fs).rows.length, design(top, t, fs).rows.length + 3);
  assert.equal(is(edit.setPlacedOn(all2, "scaffold", false)), "ensembl-grch38-toplevel");
  assert.deepEqual(edit.placedOn(edit.setPlacedOn(top, "chromosome", false)), ["chromosome"]);   // never none
});


test("the form rebuilds T2T-CHM13's and GRCh37's editions: masks, mitochondria, layouts", { skip }, async () => {
  const fs = await editions(cat);
  // T2T-CHM13: v2.0 by default; the consortium's short-read file is two guide goals, each a choice of its own; the
  // masked sets from the shelf.
  const t = await designTables(cat, "t2t-chm13", shelfOf("t2t-chm13").masks.map((m) => m.layer));
  const is = (r: ReturnType<typeof edit.fromScratch>) => design(r, t, fs).equals;
  const own = t.mito.get(t.start)!;
  assert.deepEqual([t.start, own], ["GCA_009914755.4", "CP068254.1"]);
  const ctx = { hla: [], mito: own };
  const v2 = edit.fromScratch(t.start);
  assert.equal(is(v2), "chm13v2.0");
  const pars = SHELVES["t2t-chm13"].guide.find((g) => edit.hasMask(g.set(v2, true, ctx), "par_y"))!;
  const rcrs = SHELVES["t2t-chm13"].guide.find((g) => edit.mitochondrion(g.set(v2, true, ctx), own) === "J01415.2")!;
  assert.notEqual(pars, rcrs);
  assert.equal(is(pars.set(v2, true, ctx)), "chm13v2.0-maskedY");
  const sr = rcrs.set(pars.set(v2, true, ctx), true, ctx);
  assert.equal(is(sr), "chm13v2.0-maskedY-rCRS");
  assert.ok(pars.has(sr, ctx) && rcrs.has(sr, ctx));
  // Each goal off undoes its own choice only.
  assert.ok(!pars.has(pars.set(sr, false, ctx), ctx) && rcrs.has(pars.set(sr, false, ctx), ctx));
  assert.equal(is(rcrs.set(sr, false, ctx)), "chm13v2.0-maskedY");
  assert.equal(is(rcrs.set(pars.set(sr, false, ctx), false, ctx)), "chm13v2.0");
  assert.equal(edit.mitochondrion(sr, own), "J01415.2");
  assert.deepEqual(edit.primary(sr)!.exclude, [own]);
  assert.equal(is(edit.setNamespace(edit.setMitochondrion(v2, own, null), "grc")), "ensembl-chm13v2.0");
  assert.equal(is(edit.setNamespace(edit.setMitochondrion(v2, own, null), "refseq")), "chm13v2.0-refseq");
  assert.equal(is(edit.setEbv(sr, true)), "chm13v2.0-maskedY-rCRS-EBV");
  const xx = edit.setMask(edit.setMask(edit.setMitochondrion(v2, own, "J01415.2"), "t2t_dj_rdna_phr", true), "chry", true);
  assert.equal(is(xx), "chm13v2.0-dj-rdna-phr-xx");
  assert.equal(is(edit.setMask(edit.setMask(xx, "chry", false), "par_y", true)), "chm13v2.0-dj-rdna-phr-xy");
  // Another release keeps the choice: the release's own (v1.1's is the same root), or rCRS.
  assert.equal(is(edit.setRelease(v2, "GCA_009914755.3", (a) => t.mito.get(a) ?? null)), "chm13v1.1");
  assert.equal(edit.mitochondrion(edit.setRelease(sr, "GCA_009914755.3", (a) => t.mito.get(a) ?? null), own), "J01415.2");
  // GRCh37: hg19 is p0 with the Yoruba mitochondrion (p0 has none of its own), IUPAC as N; Ensembl's toplevel pads.
  const g = await designTables(cat, "grch37", shelfOf("grch37").masks.map((m) => m.layer));
  const is37 = (r: ReturnType<typeof edit.fromScratch>) => design(r, g, fs).equals;
  assert.equal(g.start, "GCA_000001405.14");
  assert.equal(g.mito.get("GCA_000001405.1"), undefined);
  let hg19 = edit.fromScratch("GCA_000001405.1");
  for (const role of ["unlocalized-scaffold", "unplaced-scaffold", "alt-scaffold"]) hg19 = edit.setRole(hg19, role, true);
  hg19 = edit.setIupacToN(edit.setMitochondrion(hg19, null, "AF347015.1"), true);
  assert.equal(edit.mitochondrion(hg19, null), "AF347015.1");
  assert.equal(is37(hg19), "hg19");
  // Any mitochondrion with any release: rCRS added to p0 (which has none) is p13's own, and moving between them
  // keeps one rCRS, a member or a root.
  const mito = (a: string) => g.mito.get(a) ?? null;
  const p0 = edit.setMitochondrion(edit.fromScratch("GCA_000001405.1"), null, "J01415.2");
  assert.deepEqual(edit.mitochondria(p0, null), ["J01415.2"]);
  const p13 = edit.setRelease(p0, g.start, mito);
  assert.deepEqual(edit.mitochondria(p13, mito(g.start)), ["J01415.2"]);
  assert.equal(edit.primary(p13)!.exclude, undefined);
  assert.deepEqual(design(p13, g, fs).rows.find((r) => r.root_id === "J01415.2")?.name, "chrM");
  assert.deepEqual(design(p0, g, fs).rows.filter((r) => r.root_id === "J01415.2").map((r) => [r.name, r.sha512t24u]),
                   design(p13, g, fs).rows.filter((r) => r.root_id === "J01415.2").map((r) => [r.name, r.sha512t24u]));
  assert.deepEqual(edit.mitochondria(edit.setRelease(p13, "GCA_000001405.1", mito), null), ["J01415.2"]);
  // UCSC's hg19.p13.plusMT carries two: the Yoruba as chrM, rCRS as chrMT.
  const plusMT = plainRecipe(JSON.parse(fs.find((f) => f.edition === "hg19-p13-plusmt")!.recipe));
  assert.deepEqual(edit.mitochondria(plusMT, mito(g.start)).sort(), ["AF347015.1", "J01415.2"]);
  // Its name: the chromosomes' style by default, following it; chrMT as UCSC's hg19.p13 analysis sets name rCRS.
  const sets = plainRecipe(JSON.parse(fs.find((f) => f.edition === "hg19-p13-no-alt-analysis-set")!.recipe));
  assert.equal(edit.mitochondrionOverride(sets, "J01415.2"), "chrMT");
  const plainM = edit.setMitochondrionName(sets, mito(g.start), "J01415.2", null);
  assert.equal(edit.mitochondrionOverride(plainM, "J01415.2"), null);
  assert.equal(plainM.rename.map?.["J01415.2"], undefined);   // the release's own: named by its namespace
  assert.equal(design(plainM, g, fs).rows.find((r) => r.root_id === "J01415.2")!.name, "chrM");
  assert.equal(is37(edit.setMitochondrionName(plainM, mito(g.start), "J01415.2", "chrMT")), "hg19-p13-no-alt-analysis-set");
  const added = edit.setNamespace(p0, "genbank");   // p0 with rCRS added: its default name follows the namespace
  assert.equal(added.rename.map?.["J01415.2"], "J01415.2");
  assert.equal(edit.setNamespace(edit.setMitochondrionName(p0, null, "J01415.2", "chrMT"), "genbank").rename.map?.["J01415.2"], "chrMT");
  // The goal that carries the Yoruba mitochondrion (found by what it does, not its wording).
  const yoruba = SHELVES.grch37.guide.find((x) => edit.mitochondrion(x.set(edit.fromScratch(g.start), true, { hla: [], mito: mito(g.start) }), mito(g.start)) === "AF347015.1")!;
  assert.ok(yoruba.has(hg19, { hla: [], mito: null }));
  let top = edit.fromScratch(g.start);
  for (const role of edit.ROLES.slice(1)) top = edit.setRole(top, role, true);
  top = edit.setLayout(edit.setMask(edit.setNamespace(edit.setChromosomeNames(top, "grc"), "genbank"), "par_y", true), "pad");
  assert.equal(edit.layoutOf(top), "pad");
  assert.ok(design(top, g, fs).rows.some((r) => r.operations.includes("pad")));
});


test("every book's guide goals switch on and off, and compile", { skip }, async () => {
  const fs = await editions(cat);
  for (const [book, shelf] of Object.entries(SHELVES)) {
    const t = await designTables(cat, book, shelf.masks.map((m) => m.layer));
    const ctx = { hla: t.collections.get(edit.HLA) ?? [], mito: t.mito.get(t.start) ?? null };
    const start = edit.fromScratch(t.start);
    for (const g of shelf.guide) {
      const on = g.set(start, true, ctx), off = g.set(on, false, ctx);
      assert.ok(g.has(on, ctx) && !g.has(off, ctx), `${book}: ${g.goal}`);
      assert.notEqual(design(on, t, fs).rows.length, 0, `${book}: ${g.goal}`);   // compiles (throws otherwise)
      assert.deepEqual(design(off, t, fs).rows, design(start, t, fs).rows, `${book}: ${g.goal} off`);
    }
  }
});


test("coordinate systems: names and lengths, whatever the order and bases", { skip }, async () => {
  const systems = new Map(await Promise.all(["grch38-no-alt", "hg38-analysis-set", "hg38"].map(
    async (e) => [e, coordinateSystem(await manifest(cat, e))] as const)));
  // As the Python library computes them (refbook.seqcol.level1_attributes): no-alt and the analysis set differ only
  // in bases, so they share one; hg38, with the alts, doesn't.
  assert.equal(systems.get("grch38-no-alt"), "_dMQ5dPUNVx4OGQnDAPmGMkVRWWcYV99");
  assert.equal(systems.get("hg38-analysis-set"), "_dMQ5dPUNVx4OGQnDAPmGMkVRWWcYV99");
  assert.equal(systems.get("hg38"), "6zLonuX9GDwI9EQWi1T6Q75pcwBvnM74");
  const rows = await manifest(cat, "hg38");
  assert.equal(coordinateSystem([...rows].reverse().map((r) => ({ ...r, sha512t24u: null }))), systems.get("hg38"));   // any order, no bases
});


test("compare: a digest the catalog lacks is a different sequence, whatever root its name and length fit", { skip }, async () => {
  const tables = await identifyTables(cat);
  const theirs = await manifest(cat, "grch38-no-alt");
  const chr1 = theirs.find((r) => r.name === "chr1")!;
  // chr1 at GRCh38's length, with an MD5 no cataloged sequence has; chr2 with no digest at all.
  const header = parseHeader(`@SQ\tSN:chr1\tLN:${chr1.length}\tM5:00000000000000000000000000000000\n@SQ\tSN:chr2\tLN:242193529\n`);
  const ids = rb.identifySequences(header.entries, tables);
  const ms = mine(header.entries, ids);
  assert.equal(ms[0].root_id, "CM000663.2");      // its name and length give a root...
  assert.equal(ms[0].operations, null);           // ...but its bases are no cataloged version of it
  const kinds = new Map(matches(ms, theirs).filter((m) => "name" in m).map((m) => [(m as { name: string }).name, m.kind]));
  assert.equal(kinds.get("chr1"), "different");   // not "operations": nothing says it is derived from that root
  assert.equal(kinds.get("chr2"), "unsure");      // no digest: the root, and which version can't be told
  // Renamed, by root, needs a root we know: under another name, the uncataloged chr1 matches nothing of theirs.
  const renamed = parseHeader(`@SQ\tSN:one\tLN:${chr1.length}\tM5:00000000000000000000000000000000\n`);
  const rs = matches(mine(renamed.entries, rb.identifySequences(renamed.entries, tables)), theirs);
  assert.ok(!rs.some((m) => m.kind === "renamed"));
});
