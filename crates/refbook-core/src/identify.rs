//! Identify sequences: what each entry of a sequence list is, as far as its
//! evidence goes.
//!
//! An entry has any of a name, a length, an MD5 and an `SQ.` digest (a `.fai`
//! has names and lengths; a `.dict` or CRAM header adds MD5s). Each is
//! identified on its own, with no collection-level guessing:
//!
//! - a digest the store knows pins the sequence: its root, the nucleotide
//!   operations from it, and the editions that use it (under which names);
//! - otherwise a name that names a root of that length (its own, or a stored
//!   sequence's of it, such as an N-padded one) gives the root, and the stored
//!   sequences of that root of that length (its cognates: the same bases but
//!   for N) are what it could be;
//! - a name alone gives the root, without a length to check it by.
//!
//! Anything that disagrees is a note: an unknown digest, a length other than
//! the sequence's or the root's, a name that names another root or several.

use serde::Serialize;
use std::collections::{BTreeSet, HashMap};

/// One entry of a sequence list.
#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub name: Option<String>,
    pub length: Option<u64>,
    /// The refget MD5 (any case).
    pub md5: Option<String>,
    /// The `SQ.` digest.
    pub sq: Option<String>,
}

/// A stored sequence: a row of the catalog's sequence store.
#[derive(Debug, Clone)]
pub struct Stored {
    pub sq: String,
    pub md5: String,
    pub length: u64,
    pub root_id: String,
    pub operations: Vec<String>,
}

/// The catalog tables identify reads, indexed once.
pub struct IdentifyTables {
    stored: Vec<Stored>,
    by_sq: HashMap<String, usize>,
    by_md5: HashMap<String, usize>,
    root_length: HashMap<String, u64>,
    names: HashMap<String, BTreeSet<String>>,
    of_root: HashMap<String, Vec<usize>>,
    uses: HashMap<String, Vec<(String, String)>>,
    /// Each stored sequence's derivations, by index: (root, operations).
    derived: HashMap<usize, Vec<(String, Vec<String>)>>,
}

impl IdentifyTables {
    /// `stored`: the sequence store. `roots`: (root_id, length) of every
    /// root. `aliases`: (root_id, alias) in any namespace. `manifests`:
    /// (edition, name, SQ. digest, root_id) of every edition's sequences: each
    /// name names the root its edition makes the sequence from, which need not
    /// be the store's root for it (DRAGEN masks whole HLA alleles, so alleles
    /// of one length share a sequence of N), and the sequence is that root's.
    /// `derivations`: (SQ. digest, root_id, operations), every known way to
    /// make each stored sequence (derivations.parquet).
    pub fn new(
        stored: Vec<Stored>,
        roots: Vec<(String, u64)>,
        aliases: Vec<(String, String)>,
        manifests: Vec<(String, String, String, String)>,
        derivations: Vec<(String, String, Vec<String>)>,
    ) -> Self {
        let by_sq = stored
            .iter()
            .enumerate()
            .map(|(i, s)| (s.sq.clone(), i))
            .collect();
        let by_md5: HashMap<String, usize> = stored
            .iter()
            .enumerate()
            .map(|(i, s)| (s.md5.to_ascii_lowercase(), i))
            .collect();
        let mut of_root: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, s) in stored.iter().enumerate() {
            of_root.entry(s.root_id.clone()).or_default().push(i);
        }
        let mut names: HashMap<String, BTreeSet<String>> = HashMap::new();
        for (root, alias) in aliases {
            names.entry(alias).or_default().insert(root);
        }
        let mut t = IdentifyTables {
            stored,
            by_sq,
            by_md5,
            root_length: roots.into_iter().collect(),
            names,
            of_root,
            uses: HashMap::new(),
            derived: HashMap::new(),
        };
        for (sq, root, operations) in derivations {
            if let Some(&i) = t.by_sq.get(&sq) {
                let of = t.of_root.entry(root.clone()).or_default();
                if !of.contains(&i) {
                    of.push(i);
                }
                t.derived.entry(i).or_default().push((root, operations));
            }
        }
        for (edition, name, sq, root) in manifests {
            if let Some(&i) = t.by_sq.get(&sq) {
                let of = t.of_root.entry(root.clone()).or_default();
                if !of.contains(&i) {
                    of.push(i);
                }
                t.names.entry(name.clone()).or_default().insert(root);
                t.uses.entry(sq).or_default().push((edition, name));
            }
        }
        for v in t.uses.values_mut() {
            v.sort();
        }
        for v in t.of_root.values_mut() {
            v.sort_by(|&a, &b| t.stored[a].sq.cmp(&t.stored[b].sq));
        }
        t
    }
}

/// What an identification rests on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Evidence {
    /// A digest the store knows.
    Digest,
    /// A name that names one root, of the entry's length.
    NameAndLength,
    /// A name that names one root; no length to check it by.
    Name,
    /// Nothing the catalog knows.
    Nothing,
}

/// An edition that uses a sequence, under a name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EditionUse {
    pub edition: String,
    pub name: String,
    /// The `SQ.` digest of the sequence it uses.
    pub sequence: String,
}

/// Something about an entry that disagrees with the catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Note {
    /// The entry's digest is not in the store: a sequence the catalog lacks.
    UnknownDigest { digest: String },
    /// The MD5 and the `SQ.` digest are of different stored sequences.
    DigestsDisagree,
    /// The entry's length is not the sequence's (or, without a known digest,
    /// the root's).
    LengthDiffers { expected: u64 },
    /// The name names other roots than the sequence's.
    NameOfOtherRoots { roots: Vec<String> },
    /// The name names several roots of this length (or, without a length,
    /// several roots).
    AmbiguousName { roots: Vec<String> },
    /// The name names roots, none of the entry's length.
    NoRootOfThisLength { roots: Vec<String> },
}

/// What one entry is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Identity {
    pub evidence: Evidence,
    /// The stored sequence, when a digest pins it.
    pub sequence: Option<String>,
    pub md5: Option<String>,
    pub length: Option<u64>,
    pub root_id: Option<String>,
    /// The operations from the root, when the sequence is pinned.
    pub operations: Option<Vec<String>>,
    /// Without a known digest: the stored sequences of the root of the
    /// entry's length, any of which it could be.
    pub cognates: Vec<String>,
    /// The editions that use the sequence (or, without a known digest, any of
    /// its cognates under the entry's name).
    pub editions: Vec<EditionUse>,
    pub notes: Vec<Note>,
}

fn uses_of<'a>(t: &'a IdentifyTables, sq: &str) -> impl Iterator<Item = EditionUse> + 'a {
    let sq = sq.to_string();
    t.uses
        .get(&sq)
        .into_iter()
        .flatten()
        .map(move |(f, n)| EditionUse {
            edition: f.clone(),
            name: n.clone(),
            sequence: sq.clone(),
        })
}

/// Identify one entry.
pub fn identify_entry(e: &Entry, t: &IdentifyTables) -> Identity {
    let mut notes = Vec::new();
    let by_md5 = e
        .md5
        .as_ref()
        .map(|m| (m, t.by_md5.get(&m.to_ascii_lowercase()).copied()));
    let by_sq = e.sq.as_ref().map(|s| (s, t.by_sq.get(s).copied()));
    for (digest, found) in by_md5.iter().chain(by_sq.iter()) {
        if found.is_none() {
            notes.push(Note::UnknownDigest {
                digest: digest.to_string(),
            });
        }
    }
    let found: BTreeSet<usize> = by_md5
        .iter()
        .chain(by_sq.iter())
        .filter_map(|(_, f)| *f)
        .collect();
    if found.len() > 1 {
        notes.push(Note::DigestsDisagree);
    }
    let named: Vec<String> = e
        .name
        .as_ref()
        .and_then(|n| t.names.get(n))
        .map(|r| r.iter().cloned().collect())
        .unwrap_or_default();

    if let (Some(&i), 1) = (found.iter().next(), found.len()) {
        let s = &t.stored[i];
        if e.length.is_some_and(|l| l != s.length) {
            notes.push(Note::LengthDiffers { expected: s.length });
        }
        // The name may name any root the sequence is made from, not only the
        // store's: alleles DRAGEN masks whole share a sequence of N. Where it
        // names one such root other than the store's, that root is the answer,
        // made by its own derivation (the fewest operations, if several).
        let makes = |r: &String| t.of_root.get(r).is_some_and(|of| of.contains(&i));
        let makers: Vec<&String> = named.iter().filter(|r| makes(r)).collect();
        if !named.is_empty() && makers.is_empty() {
            notes.push(Note::NameOfOtherRoots {
                roots: named.clone(),
            });
        }
        let (root, operations) = match makers.as_slice() {
            [r] if **r != s.root_id => t
                .derived
                .get(&i)
                .into_iter()
                .flatten()
                .filter(|(dr, _)| dr == *r)
                .min_by_key(|(_, ops)| ops.len())
                .map(|(dr, ops)| (dr.clone(), ops.clone()))
                .unwrap_or_else(|| (s.root_id.clone(), s.operations.clone())),
            _ => (s.root_id.clone(), s.operations.clone()),
        };
        return Identity {
            evidence: Evidence::Digest,
            sequence: Some(s.sq.clone()),
            md5: Some(s.md5.clone()),
            length: Some(s.length),
            root_id: Some(root),
            operations: Some(operations),
            cognates: vec![],
            editions: uses_of(t, &s.sq).collect(),
            notes,
        };
    }

    // No digest pins it: the root the name gives, checked by the length.
    let mut id = Identity {
        evidence: Evidence::Nothing,
        sequence: None,
        md5: None,
        length: e.length,
        root_id: None,
        operations: None,
        cognates: vec![],
        editions: vec![],
        notes,
    };
    if named.is_empty() {
        return id;
    }
    let roots: Vec<String> = match e.length {
        Some(l) => named
            .iter()
            .filter(|r| {
                // The root's own length, or a stored sequence's of it (a padded one is longer).
                t.root_length.get(*r) == Some(&l)
                    || t.of_root
                        .get(*r)
                        .into_iter()
                        .flatten()
                        .any(|&i| t.stored[i].length == l)
            })
            .cloned()
            .collect(),
        None => named.clone(),
    };
    match roots.len() {
        0 => {
            if let [only] = named.as_slice()
                && let Some(&expected) = t.root_length.get(only)
            {
                id.notes.push(Note::LengthDiffers { expected });
            }
            id.notes.push(Note::NoRootOfThisLength { roots: named });
            return id;
        }
        1 => {}
        _ => {
            id.notes.push(Note::AmbiguousName { roots });
            return id;
        }
    }
    let root = roots[0].clone();
    id.evidence = if e.length.is_some() {
        Evidence::NameAndLength
    } else {
        Evidence::Name
    };
    id.length = e.length.or_else(|| t.root_length.get(&root).copied());
    // An entry with a digest the store lacks is none of the stored cognates.
    if e.md5.is_none() && e.sq.is_none() {
        let name = e.name.as_deref().unwrap_or_default();
        for &i in t.of_root.get(&root).into_iter().flatten() {
            let s = &t.stored[i];
            if Some(s.length) == id.length {
                id.cognates.push(s.sq.clone());
                id.editions
                    .extend(uses_of(t, &s.sq).filter(|u| u.name == name));
            }
        }
        id.editions
            .sort_by(|a, b| (&a.edition, &a.name).cmp(&(&b.edition, &b.name)));
    }
    id.root_id = Some(root);
    id
}

/// Identify every entry of a sequence list, in order.
pub fn identify(entries: &[Entry], t: &IdentifyTables) -> Vec<Identity> {
    entries.iter().map(|e| identify_entry(e, t)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tables() -> IdentifyTables {
        let st = |sq: &str, md5: &str, len, root: &str, ops: &[&str]| Stored {
            sq: sq.into(),
            md5: md5.into(),
            length: len,
            root_id: root.into(),
            operations: ops.iter().map(|o| o.to_string()).collect(),
        };
        let s = |a: &str, b: &str| (a.to_string(), b.to_string());
        IdentifyTables::new(
            vec![
                st("SQ.r1", "aa", 100, "R1", &[]),
                st("SQ.r1n", "ab", 100, "R1", &["iupac_to_n"]),
                st("SQ.r2", "bb", 50, "R2", &[]),
                st("SQ.r3", "cc", 50, "R3", &[]),
                st("SQ.r2p", "bp", 80, "R2", &["pad"]),
            ],
            vec![("R1".into(), 100), ("R2".into(), 50), ("R3".into(), 50)],
            vec![
                s("R1", "chr1"),
                s("R1", "1"),
                s("R2", "chrX"),
                s("R3", "chrX"),
                s("R2", "X_HAP1"),
            ],
            vec![
                ("hg".into(), "chr1".into(), "SQ.r1n".into(), "R1".into()),
                ("grc".into(), "chr1".into(), "SQ.r1".into(), "R1".into()),
                ("ens".into(), "1".into(), "SQ.r1".into(), "R1".into()),
                ("grc".into(), "chrX".into(), "SQ.r2".into(), "R2".into()),
            ],
            vec![],
        )
    }

    fn entry(name: Option<&str>, length: Option<u64>, md5: Option<&str>) -> Entry {
        Entry {
            name: name.map(Into::into),
            length,
            md5: md5.map(Into::into),
            sq: None,
        }
    }

    #[test]
    fn a_known_digest_pins_the_sequence() {
        let t = tables();
        let id = identify_entry(&entry(Some("chr1"), Some(100), Some("AB")), &t);
        assert_eq!(id.evidence, Evidence::Digest);
        assert_eq!(id.sequence.as_deref(), Some("SQ.r1n"));
        assert_eq!(id.operations, Some(vec!["iupac_to_n".to_string()]));
        assert_eq!(
            id.editions,
            vec![EditionUse {
                edition: "hg".into(),
                name: "chr1".into(),
                sequence: "SQ.r1n".into()
            }]
        );
        assert!(id.notes.is_empty());
        let by_sq = identify_entry(
            &Entry {
                sq: Some("SQ.r1n".into()),
                ..Default::default()
            },
            &t,
        );
        assert_eq!(by_sq.sequence, id.sequence);
    }

    #[test]
    fn disagreements_are_notes() {
        let t = tables();
        let id = identify_entry(&entry(Some("chrX"), Some(99), Some("aa")), &t);
        assert_eq!(id.sequence.as_deref(), Some("SQ.r1"));
        assert_eq!(
            id.notes,
            vec![
                Note::LengthDiffers { expected: 100 },
                Note::NameOfOtherRoots {
                    roots: vec!["R2".into(), "R3".into()]
                }
            ]
        );
        let both = Entry {
            md5: Some("aa".into()),
            sq: Some("SQ.r2".into()),
            ..Default::default()
        };
        assert!(
            identify_entry(&both, &t)
                .notes
                .contains(&Note::DigestsDisagree)
        );
    }

    #[test]
    fn name_and_length_give_the_root_and_its_cognates() {
        let t = tables();
        let id = identify_entry(&entry(Some("chr1"), Some(100), None), &t);
        assert_eq!(id.evidence, Evidence::NameAndLength);
        assert_eq!(
            (id.root_id.as_deref(), id.sequence.as_deref()),
            (Some("R1"), None)
        );
        assert_eq!(id.cognates, vec!["SQ.r1", "SQ.r1n"]);
        assert_eq!(
            id.editions
                .iter()
                .map(|u| u.edition.as_str())
                .collect::<Vec<_>>(),
            ["grc", "hg"]
        );
        let id = identify_entry(&entry(Some("1"), None, None), &t);
        assert_eq!(
            (id.evidence, id.root_id.as_deref()),
            (Evidence::Name, Some("R1"))
        );
    }

    #[test]
    fn an_unknown_digest_is_a_version_of_the_root_we_lack() {
        let t = tables();
        let id = identify_entry(&entry(Some("chr1"), Some(100), Some("ff")), &t);
        assert_eq!(
            (id.evidence, id.root_id.as_deref()),
            (Evidence::NameAndLength, Some("R1"))
        );
        assert!(id.cognates.is_empty() && id.sequence.is_none());
        assert_eq!(
            id.notes,
            vec![Note::UnknownDigest {
                digest: "ff".into()
            }]
        );
    }

    #[test]
    fn names_that_do_not_settle_it() {
        let t = tables();
        let ambiguous = identify_entry(&entry(Some("chrX"), Some(50), None), &t);
        assert_eq!(ambiguous.evidence, Evidence::Nothing);
        assert_eq!(
            ambiguous.notes,
            vec![Note::AmbiguousName {
                roots: vec!["R2".into(), "R3".into()]
            }]
        );
        let wrong = identify_entry(&entry(Some("chr1"), Some(7), None), &t);
        assert_eq!(
            wrong.notes,
            vec![
                Note::LengthDiffers { expected: 100 },
                Note::NoRootOfThisLength {
                    roots: vec!["R1".into()]
                }
            ]
        );
        assert_eq!(
            identify_entry(&entry(Some("chrZ"), Some(5), None), &t).evidence,
            Evidence::Nothing
        );
        assert_eq!(
            identify_entry(&entry(None, Some(100), None), &t).evidence,
            Evidence::Nothing
        );
    }

    #[test]
    fn a_padded_length_gives_the_root_and_its_padded_cognates() {
        let t = tables();
        let id = identify_entry(&entry(Some("X_HAP1"), Some(80), None), &t);
        assert_eq!(
            (id.evidence, id.root_id.as_deref(), id.length),
            (Evidence::NameAndLength, Some("R2"), Some(80))
        );
        assert_eq!(id.cognates, vec!["SQ.r2p"]);
        assert!(id.notes.is_empty());
        let root = identify_entry(&entry(Some("X_HAP1"), Some(50), None), &t);
        assert_eq!(root.cognates, vec!["SQ.r2"]);
    }

    #[test]
    fn a_sequence_made_from_two_roots_names_each_its_own() {
        // Two alleles of one length, wholly masked: one sequence of N, stored
        // under A1, made from A2 too. Each edition's name names its own root.
        let st = |sq: &str, md5: &str, root: &str, ops: &[&str]| Stored {
            sq: sq.into(),
            md5: md5.into(),
            length: 10,
            root_id: root.into(),
            operations: ops.iter().map(|o| o.to_string()).collect(),
        };
        let m = |f: &str, n: &str, sq: &str, r: &str| (f.into(), n.into(), sq.into(), r.into());
        let t = IdentifyTables::new(
            vec![
                st("SQ.a1", "a1", "A1", &[]),
                st("SQ.a2", "a2", "A2", &[]),
                st("SQ.n", "nn", "A1", &["mask"]),
            ],
            vec![("A1".into(), 10), ("A2".into(), 10)],
            vec![],
            vec![
                m("plain", "HLA-A1", "SQ.a1", "A1"),
                m("plain", "HLA-A2", "SQ.a2", "A2"),
                m("masked", "HLA-A1", "SQ.n", "A1"),
                m("masked", "HLA-A2", "SQ.n", "A2"),
            ],
            vec![
                ("SQ.n".into(), "A1".into(), vec!["mask".into()]),
                ("SQ.n".into(), "A2".into(), vec!["mask".into()]),
            ],
        );
        let id = identify_entry(&entry(Some("HLA-A2"), Some(10), None), &t);
        assert_eq!(id.evidence, Evidence::NameAndLength);
        assert_eq!(id.root_id.as_deref(), Some("A2"));
        assert_eq!(id.cognates, vec!["SQ.a2", "SQ.n"]);
        assert!(id.notes.is_empty());
        // By digest: the root the name gives, by its own derivation; without
        // a name, the store's.
        let by_md5 = Entry {
            md5: Some("nn".into()),
            ..entry(Some("HLA-A2"), Some(10), None)
        };
        let id = identify_entry(&by_md5, &t);
        assert_eq!(id.root_id.as_deref(), Some("A2"));
        assert_eq!(id.operations, Some(vec!["mask".to_string()]));
        assert!(id.notes.is_empty());
        let unnamed = identify_entry(&entry(None, None, Some("nn")), &t);
        assert_eq!(unnamed.root_id.as_deref(), Some("A1"));
        let other = Entry {
            md5: Some("a1".into()),
            ..entry(Some("HLA-A2"), Some(10), None)
        };
        assert!(matches!(
            identify_entry(&other, &t).notes.as_slice(),
            [Note::NameOfOtherRoots { .. }]
        ));
    }
}
