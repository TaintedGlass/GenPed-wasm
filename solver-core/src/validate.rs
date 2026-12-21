//! Graph validation: duplicate ids, dangling links and parent cycles.

use crate::model::{Person, Sex, TwinZygosity};
use std::collections::{HashMap, HashSet};

/// Two people can be partners unless both are known to be the same sex.
///
/// A man and a man, or a woman and a woman, cannot produce a child, so such a
/// couple is not a biological pairing. A person whose sex is unknown may be
/// anybody, so an unknown-sex person may partner with anyone.
pub fn can_be_partners(a: Sex, b: Sex) -> bool {
    !((a == Sex::Male && b == Sex::Male) || (a == Sex::Female && b == Sex::Female))
}

/// The parental roles each person is recorded in, read from the child links.
///
/// A person can be recorded as a mother, as a father, or (in a malformed
/// pedigree) as both. An id only counts as a role when it refers to someone who
/// is actually in the pedigree.
fn parent_roles(persons: &[Person]) -> HashMap<&str, (bool, bool)> {
    let ids: HashSet<&str> = persons.iter().map(|p| p.id.as_str()).collect();
    let mut roles: HashMap<&str, (bool, bool)> = HashMap::new();
    for person in persons {
        for (id, is_mother) in [
            (person.mother_id.as_deref(), true),
            (person.father_id.as_deref(), false),
        ] {
            let Some(id) = id.filter(|id| !id.is_empty() && ids.contains(id)) else {
                continue;
            };
            let entry = roles.entry(id).or_insert((false, false));
            if is_mother {
                entry.0 = true;
            } else {
                entry.1 = true;
            }
        }
    }
    roles
}

/// Read the pedigree with every single-role parent's sex fixed by that role.
///
/// A mother is a woman and a father is a man: an unknown-sex person listed as a
/// father must get the male genotype space, not the mixed one, and the same
/// holds for the founder prior. Someone recorded in both roles has no fixed sex
/// to read, so their declared sex is kept and the conflict is warned about.
pub fn normalise_parent_sexes(persons: &[Person]) -> Vec<Person> {
    let roles = parent_roles(persons);
    persons
        .iter()
        .map(|person| {
            let mut person = person.clone();
            if let Some(&(mother, father)) = roles.get(person.id.as_str()) {
                if mother && !father {
                    person.sex = Sex::Female;
                } else if father && !mother {
                    person.sex = Sex::Male;
                }
            }
            person
        })
        .collect()
}

/// One effective twin link: the zygosity is what the solver actually uses.
#[derive(Debug, Clone, PartialEq)]
pub struct TwinPair {
    pub a: String,
    pub b: String,
    pub zygosity: TwinZygosity,
}

/// A direction-free pair key that stays unambiguous when an id contains `|`.
///
/// Plain `"{a}|{b}"` joining reads `x|y` + `z` and `x` + `y|z` the same, so
/// each side is length-prefixed (the TS reference's `pairMemoKey`).
fn pair_key(a: &str, b: &str) -> String {
    if a < b {
        format!("{}:{}|{}:{}", a.len(), a, b.len(), b)
    } else {
        format!("{}:{}|{}:{}", b.len(), b, a.len(), a)
    }
}

/// A parent id only counts when it is present and non-empty.
fn present_id(id: &Option<String>) -> Option<&str> {
    id.as_deref().filter(|id| !id.is_empty())
}

fn person_name(person: &Person) -> String {
    if person.label.is_empty() {
        person.id.clone()
    } else {
        person.label.clone()
    }
}

/// The one id -> person rule every reader follows: the last record wins.
///
/// Duplicate ids are malformed input. [`validate_pedigree`] warns about them
/// and the solver refuses the payload with an empty result, like the TS
/// reference (`peel` in `peeling.rs` guards it). Until that refusal reaches
/// every caller, no reader may resolve a duplicate differently from another:
/// the TS validator's `Map` and the solver's `person_index` both keep the last
/// record, so every lookup here does too.
fn last_by_id(persons: &[Person]) -> HashMap<&str, &Person> {
    persons.iter().map(|p| (p.id.as_str(), p)).collect()
}

/// The twin links the model can use, and every problem with the recorded ones.
///
/// A twin link is symmetric: both twins record each other. A one-sided link, a
/// link to someone who is not in the pedigree, or one person claimed by several
/// "twins" is not a pair, so it is warned about and left out. Monozygotic (MZ)
/// twins share one genotype; dizygotic (DZ) twins are ordinary full siblings.
///
/// Two data errors keep the link but change its reading:
/// - opposite recorded sexes cannot be one zygote, so MZ is read as DZ (a
///   sex-linked model would otherwise be made impossible by a typo);
/// - a pair that disagrees about zygosity is read as DZ.
///
/// Different recorded parents is warned about; an MZ link is then refused,
/// because one zygote cannot have two parentages (a DZ pair keeps both). A pair
/// that is also a couple is refused as twins for the same reason: the two
/// relations contradict.
pub fn twin_links(persons: &[Person], couples: &[Vec<String>]) -> (Vec<TwinPair>, Vec<String>) {
    let mut warnings = Vec::new();
    let by_id = last_by_id(persons);
    let couple_keys: HashSet<String> = couples
        .iter()
        .filter(|pair| pair.len() == 2)
        .map(|pair| pair_key(&pair[0], &pair[1]))
        .collect();
    // Co-parents of one child are partners. The child links are read once into
    // a set (the same key shape as the explicit couples) instead of rescanning
    // every person for every twin pair, which was O(twins * persons).
    let co_parent_keys: HashSet<String> = persons
        .iter()
        .filter_map(|child| {
            Some(pair_key(
                present_id(&child.mother_id)?,
                present_id(&child.father_id)?,
            ))
        })
        .collect();
    let are_partners = |a: &Person, b: &Person| -> bool {
        if a.id.is_empty() || b.id.is_empty() {
            return false;
        }
        let key = pair_key(&a.id, &b.id);
        couple_keys.contains(&key) || co_parent_keys.contains(&key)
    };

    // Everyone who names a given co-twin, in chart order.
    let mut claims: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, person) in persons.iter().enumerate() {
        let Some(twin_id) = person.twin_id.as_deref().filter(|id| !id.is_empty()) else {
            continue;
        };
        // An empty id is no person: the pair loop never forms a pair with one,
        // so it must not count as a claimant that vetoes a real pair either.
        if person.id.is_empty() {
            continue;
        }
        if twin_id == person.id {
            warnings.push(format!(
                "{} is recorded as their own twin.",
                person_name(person)
            ));
            continue;
        }
        if !by_id.contains_key(twin_id) {
            warnings.push(format!(
                "{} references a twin that is not in the pedigree ({}).",
                person_name(person),
                twin_id
            ));
            continue;
        }
        claims.entry(twin_id).or_default().push(index);
    }
    // One person claimed by several is not a pair: warn once per claimed person.
    for person in persons {
        let claimants = claims
            .get(person.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or_default();
        if claimants.len() < 2 {
            continue;
        }
        let names: Vec<String> = claimants
            .iter()
            .map(|&i| person_name(&persons[i]))
            .collect();
        warnings.push(format!(
            "{} is recorded as the twin of more than one person ({}).",
            person_name(person),
            names.join(", ")
        ));
    }

    let mut pairs = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for person in persons {
        let Some(twin_id) = person.twin_id.as_deref().filter(|id| !id.is_empty()) else {
            continue;
        };
        if twin_id == person.id {
            continue;
        }
        let Some(twin) = by_id.get(twin_id).copied() else {
            continue;
        };
        // An empty id is no person: the claims phase reads "" as no twin,
        // so an empty-id record never forms a pair the solver could use.
        if person.id.is_empty() || twin.id.is_empty() {
            continue;
        }
        if twin.twin_id.as_deref().filter(|id| !id.is_empty()) != Some(person.id.as_str()) {
            warnings.push(format!(
                "{} is recorded as the twin of {}, but {} does not record {} as a twin.",
                person_name(person),
                person_name(twin),
                person_name(twin),
                person_name(person)
            ));
            continue;
        }
        // Several claims on either end were already reported above.
        if claims
            .get(person.id.as_str())
            .is_some_and(|list| list.len() > 1)
            || claims
                .get(twin.id.as_str())
                .is_some_and(|list| list.len() > 1)
        {
            continue;
        }
        let key = pair_key(&person.id, &twin.id);
        if !seen.insert(key) {
            continue;
        }

        if are_partners(person, twin) {
            warnings.push(format!(
                "{} and {} are recorded as twins but also as partners.",
                person_name(person),
                person_name(twin)
            ));
            continue;
        }

        let mut zygosity = TwinZygosity::DZ;
        let person_mz = person.twin_zygosity == Some(TwinZygosity::MZ);
        let twin_mz = twin.twin_zygosity == Some(TwinZygosity::MZ);
        if person_mz && twin_mz {
            zygosity = TwinZygosity::MZ;
        } else if person_mz != twin_mz {
            warnings.push(format!(
                "{} and {} disagree about whether they are monozygotic; read as dizygotic.",
                person_name(person),
                person_name(twin)
            ));
        }

        // One zygote has one sex. Opposite recorded sexes are a data error, so
        // the pair is read as DZ instead of making every sex-linked model
        // impossible.
        if zygosity == TwinZygosity::MZ
            && person.sex != Sex::Unknown
            && twin.sex != Sex::Unknown
            && person.sex != twin.sex
        {
            warnings.push(format!(
                "{} and {} are recorded as monozygotic twins but have different sexes; read as dizygotic.",
                person_name(person),
                person_name(twin)
            ));
            zygosity = TwinZygosity::DZ;
        }

        // An MZ pair is one zygote from one conception. Two recorded
        // parentages contradict that, and modelling the equality while
        // keeping only one member's transmission would silently drop the
        // other's parents, so the MZ link is refused (like a pair that is
        // also a couple). DZ twins are ordinary siblings: each is transmitted
        // from its own recorded parents.
        if present_id(&person.mother_id) != present_id(&twin.mother_id)
            || present_id(&person.father_id) != present_id(&twin.father_id)
        {
            warnings.push(format!(
                "{} and {} are recorded as twins but do not share the same parents.",
                person_name(person),
                person_name(twin)
            ));
            if zygosity == TwinZygosity::MZ {
                continue;
            }
        }

        pairs.push(TwinPair {
            a: person.id.clone(),
            b: twin.id.clone(),
            zygosity,
        });
    }
    (pairs, warnings)
}

/// Every structural problem worth telling the user about.
pub fn validate_pedigree(persons: &[Person], couples: &[Vec<String>]) -> Vec<String> {
    let mut warnings = Vec::new();
    let mut ids: HashSet<&str> = HashSet::new();
    for person in persons {
        if person.id.is_empty() {
            warnings.push("An individual is missing an id.".to_string());
        }
        if !ids.insert(person.id.as_str()) {
            warnings.push(format!("Duplicate individual id: {}.", person.id));
        }
    }
    let by_id = last_by_id(persons);
    for person in persons {
        for parent_id in [person.mother_id.as_deref(), person.father_id.as_deref()]
            .into_iter()
            .flatten()
            // An empty id is no link at all: the reference engine ignores it,
            // so warning about it here would make the two engines disagree.
            .filter(|id| !id.is_empty())
        {
            if !ids.contains(parent_id) {
                warnings.push(format!(
                    "{} references a parent that is not in the pedigree ({}).",
                    display_name(person),
                    parent_id
                ));
            }
        }
        if let (Some(m), Some(f)) = (person.mother_id.as_deref(), person.father_id.as_deref()) {
            if !m.is_empty() && m == f {
                warnings.push(format!(
                    "{} has the same person listed as both parents.",
                    display_name(person)
                ));
            }
            // Two men, or two women, cannot reproduce, so a child cannot have
            // two parents of the same sex, mirroring the reference engine's
            // per-person ordering.
            if !m.is_empty() && !f.is_empty() {
                if let (Some(mother), Some(father)) = (by_id.get(m), by_id.get(f)) {
                    if !can_be_partners(mother.sex, father.sex) {
                        warnings.push(format!(
                            "{} has two {} parents ({} and {}), which cannot reproduce.",
                            display_name(person),
                            if mother.sex == Sex::Male {
                                "male"
                            } else {
                                "female"
                            },
                            display_name(mother),
                            display_name(father)
                        ));
                    }
                }
            }
        }
    }
    // A parental role fixes sex; a person recorded in two roles, or in one
    // that contradicts the sex on their record, is a data-entry conflict the
    // user should see before trusting the solve.
    let roles_by_id = parent_roles(persons);
    for person in persons {
        let Some(&(mother, father)) = roles_by_id.get(person.id.as_str()) else {
            continue;
        };
        let name = display_name(person);
        if mother && father {
            warnings.push(format!("{name} is recorded as both a mother and a father."));
        } else if mother && person.sex == Sex::Male {
            warnings.push(format!("{name} is recorded as a mother but is male."));
        } else if father && person.sex == Sex::Female {
            warnings.push(format!("{name} is recorded as a father but is female."));
        }
    }
    // An explicit partner link is a claim that these two are a couple, and a
    // couple that cannot reproduce is the same contradiction as a child with
    // two same-sex parents - say it even when no child has been recorded yet.
    for pair in couples {
        // An empty id is no couple: the model skips these too.
        if pair.len() != 2 || pair[0].is_empty() || pair[1].is_empty() {
            continue;
        }
        let (Some(a), Some(b)) = (by_id.get(pair[0].as_str()), by_id.get(pair[1].as_str())) else {
            continue;
        };
        if a.id != b.id && !can_be_partners(a.sex, b.sex) {
            warnings.push(format!(
                "{} and {} are linked as partners but cannot reproduce.",
                display_name(a),
                display_name(b)
            ));
        }
    }
    // Twin links are validated as a graph of their own: symmetry, one co-twin,
    // shared parents, not a couple, and one sex for MZ. The same function gives
    // the inference layer the pairs it may model, so warnings and maths agree.
    // Sex is read the way the solver reads it - through the parental role - so
    // a father listed as unknown is a man here too; validating the declared
    // sexes instead let the warning and the model disagree about one pair.
    warnings.extend(twin_links(&normalise_parent_sexes(persons), couples).1);
    // The reference engine reports the cycle after the per-person warnings;
    // keep the order identical so the two engines' reports compare equal.
    if has_parent_cycle(persons) {
        warnings.push(
            "The parent links contain a cycle; parentage must form a directed acyclic graph."
                .to_string(),
        );
    }
    warnings
}

fn display_name(person: &Person) -> String {
    if person.label.is_empty() {
        person.id.clone()
    } else {
        person.label.clone()
    }
}

/// A parent cycle makes the pedigree unsolvable, so it is reported rather than
/// throwing.
///
/// Iterative depth-first walk over an explicit stack: the same
/// Visiting/Done colouring as a recursion, but a pedigree thousands of
/// generations deep cannot overflow the call stack (in wasm that abort
/// would take the whole module down instead of reporting the cycle).
pub fn has_parent_cycle(persons: &[Person]) -> bool {
    let by_id = last_by_id(persons);
    #[derive(Clone, Copy, PartialEq)]
    enum State {
        Visiting,
        Done,
    }
    let mut state: HashMap<&str, State> = HashMap::new();
    // One frame per person on the walk in progress, holding the parents not
    // yet visited. Parents are pushed father-then-mother so `pop` visits the
    // mother first, exactly as the recursion read them.
    struct Frame<'a> {
        id: &'a str,
        parents: Vec<&'a str>,
    }
    let parents_of = |id: &str| -> Vec<&str> {
        by_id
            .get(id)
            .map(|person| {
                [person.mother_id.as_deref(), person.father_id.as_deref()]
                    .into_iter()
                    .flatten()
                    .filter(|parent_id| !parent_id.is_empty() && by_id.contains_key(parent_id))
                    .collect()
            })
            .unwrap_or_default()
    };
    for person in persons {
        let root = person.id.as_str();
        // Done: already cleared. Visiting: still on a walk started from an
        // earlier person; the recursion reported "no cycle through here" for
        // such a root, and any cycle through it is found by that walk.
        if state.contains_key(root) {
            continue;
        }
        state.insert(root, State::Visiting);
        let mut stack: Vec<Frame> = vec![Frame {
            id: root,
            parents: {
                let mut parents = parents_of(root);
                parents.reverse();
                parents
            },
        }];
        while let Some(frame) = stack.last_mut() {
            // Take the next parent to visit, skipping links to people not in
            // the pedigree and subtrees an earlier walk already cleared.
            let next = loop {
                let Some(parent_id) = frame.parents.pop() else {
                    break None;
                };
                match state.get(parent_id) {
                    // Back edge into the walk in progress: a cycle.
                    Some(State::Visiting) => return true,
                    // Already cleared: nothing new below it.
                    Some(State::Done) => continue,
                    None => break Some(parent_id),
                }
            };
            match next {
                Some(parent_id) => {
                    state.insert(parent_id, State::Visiting);
                    let mut parents = parents_of(parent_id);
                    parents.reverse();
                    stack.push(Frame {
                        id: parent_id,
                        parents,
                    });
                }
                None => {
                    state.insert(frame.id, State::Done);
                    stack.pop();
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn person(id: &str, mother: Option<&str>, father: Option<&str>) -> Person {
        Person {
            id: id.to_string(),
            label: id.to_string(),
            sex: Sex::Unknown,
            affected: Some(true),
            obligate_carrier: false,
            deceased: false,
            mother_id: mother.map(str::to_string),
            father_id: father.map(str::to_string),
            generation: None,
            twin_id: None,
            twin_zygosity: None,
        }
    }

    #[test]
    fn an_empty_parent_id_is_not_a_link_and_not_a_warning() {
        // The reference engine treats "" as absent; warning about a parent
        // that is not in the pedigree would make the engines disagree.
        let persons = vec![person("A", Some(""), Some(""))];
        assert_eq!(validate_pedigree(&persons, &[]), Vec::<String>::new());
    }

    #[test]
    fn empty_parent_ids_are_not_a_same_sex_parent_pair() {
        // Even with a person whose id is "", an empty parent id is absent.
        // Both would-be parents are male: before the guard the pair was
        // resolved and warned about as two men, now the empty one is no link.
        let mut ghost = person("", Some(""), None);
        ghost.sex = Sex::Male;
        let mut father = person("F", None, None);
        father.sex = Sex::Male;
        let persons = vec![ghost, father, person("C", Some(""), Some("F"))];
        let warnings = validate_pedigree(&persons, &[]);
        assert!(
            !warnings
                .iter()
                .any(|warning| warning.contains("cannot reproduce")),
            "{warnings:?}"
        );
    }

    #[test]
    fn an_empty_id_is_never_a_twin() {
        // The claims phase reads "" as no twin; the pair loop must too, or the
        // person with id "" is paired with F and the solver equates them.
        let persons = vec![
            twin("", Sex::Male, Some("F"), Some(TwinZygosity::MZ)),
            twin("F", Sex::Male, Some(""), Some(TwinZygosity::MZ)),
        ];
        let (pairs, warnings) = twin_links(&persons, &[]);
        assert!(pairs.is_empty(), "{pairs:?}");
        assert!(
            !warnings
                .iter()
                .any(|warning| warning.contains("as partners")),
            "{warnings:?}"
        );
    }

    #[test]
    fn an_empty_parent_id_is_the_same_as_no_parent_for_twins() {
        // "" is absent everywhere else, so Some("") vs None is one parentage:
        // an MZ pair must not be refused with "do not share the same parents".
        let mut first = twin("T1", Sex::Male, Some("T2"), Some(TwinZygosity::MZ));
        first.mother_id = Some(String::new());
        let second = twin("T2", Sex::Male, Some("T1"), Some(TwinZygosity::MZ));
        let (pairs, warnings) = twin_links(&[first, second], &[]);
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].zygosity, TwinZygosity::MZ);
    }

    #[test]
    fn pair_keys_are_unambiguous_when_an_id_contains_a_pipe() {
        // ("x|y", "z") as a couple and ("x", "y|z") as twins both read
        // "x|y|z" under plain "|"-joining; the real twin pair must be kept.
        let persons = vec![
            twin("x", Sex::Male, Some("y|z"), Some(TwinZygosity::MZ)),
            twin("y|z", Sex::Male, Some("x"), Some(TwinZygosity::MZ)),
        ];
        let couples = vec![vec!["x|y".to_string(), "z".to_string()]];
        let (pairs, warnings) = twin_links(&persons, &couples);
        assert_eq!(pairs.len(), 1, "{warnings:?}");
        assert!(
            !warnings
                .iter()
                .any(|warning| warning.contains("as partners")),
            "{warnings:?}"
        );
    }

    #[test]
    fn distinct_twin_pairs_are_not_dropped_by_key_collision() {
        let persons = vec![
            twin("x", Sex::Male, Some("y|z"), Some(TwinZygosity::MZ)),
            twin("y|z", Sex::Male, Some("x"), Some(TwinZygosity::MZ)),
            twin("x|y", Sex::Male, Some("z"), Some(TwinZygosity::MZ)),
            twin("z", Sex::Male, Some("x|y"), Some(TwinZygosity::MZ)),
        ];
        let (pairs, _) = twin_links(&persons, &[]);
        assert_eq!(pairs.len(), 2, "{pairs:?}");
    }

    #[test]
    fn an_empty_id_couple_is_not_reported_as_partners() {
        // analyze_pedigree skips empty-id couples; the warning must not
        // resolve "" against the person whose id is "" and name them "".
        let mut ghost = person("", Some(""), None);
        ghost.sex = Sex::Male;
        let mut father = person("F", None, None);
        father.sex = Sex::Male;
        let persons = vec![ghost, father];
        let warnings = validate_pedigree(&persons, &[vec![String::new(), "F".to_string()]]);
        assert!(
            !warnings
                .iter()
                .any(|warning| warning.contains("cannot reproduce")),
            "{warnings:?}"
        );
    }

    #[test]
    fn an_id_lookup_reads_the_last_record() {
        // Duplicate ids are refused before a solve (the peel guard mirrors the
        // TS reference), but every reader must still resolve them the same
        // way: the last record wins, as in the TS validator's Map and the
        // solver's person_index.
        let mut first = person("A", None, None);
        first.sex = Sex::Male;
        let mut second = person("A", None, None);
        second.sex = Sex::Female;
        let persons = [first, second];
        let by_id = last_by_id(&persons);
        assert_eq!(by_id["A"].sex, Sex::Female);
    }

    #[test]
    fn co_parents_of_a_child_are_partners() {
        // Child links are precomputed into a key set; a twin pair that share a
        // child must still be refused as a couple.
        let persons = vec![
            twin("T1", Sex::Male, Some("T2"), Some(TwinZygosity::MZ)),
            twin("T2", Sex::Female, Some("T1"), Some(TwinZygosity::MZ)),
            person("C", Some("T2"), Some("T1")),
        ];
        let (pairs, warnings) = twin_links(&persons, &[]);
        assert!(pairs.is_empty());
        assert!(
            warnings.contains(&"T1 and T2 are recorded as twins but also as partners.".to_string())
        );
    }

    #[test]
    fn an_empty_id_claimant_does_not_veto_a_real_twin_pair() {
        // The ghost claims B, but an empty id is no person: the mutual A <-> B
        // pair must survive, and the "more than one person" warning must not
        // name an empty claimant.
        let persons = vec![
            twin("", Sex::Male, Some("B"), None),
            twin("A", Sex::Male, Some("B"), Some(TwinZygosity::MZ)),
            twin("B", Sex::Male, Some("A"), Some(TwinZygosity::MZ)),
        ];
        let (pairs, warnings) = twin_links(&persons, &[]);
        assert_eq!(pairs.len(), 1, "{warnings:?}");
        assert_eq!(pairs[0].zygosity, TwinZygosity::MZ);
        assert!(
            !warnings
                .iter()
                .any(|warning| warning.contains("more than one person")),
            "{warnings:?}"
        );
    }

    #[test]
    fn a_same_sex_parent_warning_names_unlabelled_parents_by_id() {
        let mut mother = person("M", None, None);
        mother.label = String::new();
        mother.sex = Sex::Male;
        let mut father = person("F", None, None);
        father.sex = Sex::Male;
        let warnings = validate_pedigree(&[mother, father, person("C", Some("M"), Some("F"))], &[]);
        assert!(
            warnings
                .contains(&"C has two male parents (M and F), which cannot reproduce.".to_string()),
            "{warnings:?}"
        );
    }

    #[test]
    fn an_empty_parent_id_does_not_close_a_cycle() {
        let persons = vec![person("", Some("C"), None), person("C", Some(""), None)];
        assert!(!has_parent_cycle(&persons));
    }

    fn twin(id: &str, sex: Sex, twin_id: Option<&str>, zygosity: Option<TwinZygosity>) -> Person {
        let mut p = person(id, None, None);
        p.sex = sex;
        p.twin_id = twin_id.map(str::to_string);
        p.twin_zygosity = zygosity;
        p
    }

    #[test]
    fn opposite_sexes_downgrade_mz_to_dz() {
        let persons = vec![
            twin("T1", Sex::Male, Some("T2"), Some(TwinZygosity::MZ)),
            twin("T2", Sex::Female, Some("T1"), Some(TwinZygosity::MZ)),
        ];
        let (pairs, warnings) = twin_links(&persons, &[]);
        // The wording is pinned to the TypeScript engine's.
        assert_eq!(
            warnings,
            vec![
                "T1 and T2 are recorded as monozygotic twins but have different sexes; read as dizygotic."
                    .to_string()
            ]
        );
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].zygosity, TwinZygosity::DZ);
    }

    #[test]
    fn an_mz_pair_with_two_parentages_is_refused() {
        let pair = |zygosity: TwinZygosity| {
            let mut first = twin("T1", Sex::Male, Some("T2"), Some(zygosity));
            first.mother_id = Some("M1".into());
            first.father_id = Some("F1".into());
            let mut second = twin("T2", Sex::Male, Some("T1"), Some(zygosity));
            second.mother_id = Some("M2".into());
            second.father_id = Some("F2".into());
            vec![first, second]
        };
        let (pairs, warnings) = twin_links(&pair(TwinZygosity::MZ), &[]);
        assert!(pairs.is_empty(), "one zygote cannot have two parentages");
        assert!(warnings.contains(
            &"T1 and T2 are recorded as twins but do not share the same parents.".to_string()
        ));
        // DZ twins are ordinary siblings: each keeps its own parents.
        let (pairs, _) = twin_links(&pair(TwinZygosity::DZ), &[]);
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].zygosity, TwinZygosity::DZ);
    }

    #[test]
    fn a_twin_cannot_also_be_a_partner() {
        let persons = vec![
            twin("T1", Sex::Male, Some("T2"), Some(TwinZygosity::MZ)),
            twin("T2", Sex::Female, Some("T1"), Some(TwinZygosity::MZ)),
        ];
        let (pairs, warnings) = twin_links(&persons, &[vec!["T1".into(), "T2".into()]]);
        assert!(pairs.is_empty());
        assert_eq!(
            warnings,
            vec!["T1 and T2 are recorded as twins but also as partners.".to_string()]
        );
    }

    #[test]
    fn one_person_cannot_be_the_twin_of_several() {
        let persons = vec![
            twin("A", Sex::Male, Some("B"), Some(TwinZygosity::MZ)),
            twin("B", Sex::Male, Some("A"), Some(TwinZygosity::MZ)),
            twin("C", Sex::Male, Some("B"), Some(TwinZygosity::MZ)),
        ];
        let (pairs, warnings) = twin_links(&persons, &[]);
        assert!(pairs.is_empty());
        assert!(warnings
            .contains(&"B is recorded as the twin of more than one person (A, C).".to_string()));
    }

    /// A line of `depth` people, each the mother of the next (P0 is the
    /// youngest). Built programmatically: a real 5,000-generation pedigree
    /// is ~1 MB of JSON and would recurse past the wasm stack.
    fn generation_chain(depth: usize) -> Vec<Person> {
        (0..depth)
            .map(|i| {
                let mother = if i + 1 < depth {
                    Some(format!("P{}", i + 1))
                } else {
                    None
                };
                person(&format!("P{i}"), mother.as_deref(), None)
            })
            .collect()
    }

    #[test]
    fn a_five_thousand_generation_chain_has_no_cycle_and_does_not_overflow() {
        let persons = generation_chain(5000);
        assert!(!has_parent_cycle(&persons));
    }

    #[test]
    fn a_cycle_at_the_top_of_a_deep_chain_is_still_found() {
        // The same 5,000-deep chain, closed into a loop at the oldest end:
        // the walk must reach it without overflowing the stack first.
        let mut persons = generation_chain(5000);
        let last = persons.len() - 1;
        persons[last].mother_id = Some("P0".to_string());
        assert!(has_parent_cycle(&persons));
    }

    #[test]
    fn twin_sex_is_read_through_the_parental_role() {
        // T2 is declared unknown but is a mother, so she is a woman while T1 is
        // a man: MZ is impossible. The declared field alone kept them MZ with
        // an all-zero equality factor on X-linked models.
        let mut first = twin("T1", Sex::Male, Some("T2"), Some(TwinZygosity::MZ));
        first.mother_id = Some("M".into());
        first.father_id = Some("F".into());
        let mut second = twin("T2", Sex::Unknown, Some("T1"), Some(TwinZygosity::MZ));
        second.mother_id = Some("M".into());
        second.father_id = Some("F".into());
        let mut child = person("C", Some("T2"), None);
        child.sex = Sex::Male;
        child.affected = Some(true);
        let persons = vec![
            person("F", None, None),
            person("M", None, None),
            first,
            second,
            child,
        ];
        let warnings = validate_pedigree(&persons, &[]);
        assert!(warnings
            .iter()
            .any(|warning| warning.contains("different sexes; read as dizygotic")));
        let (pairs, _) = twin_links(&normalise_parent_sexes(&persons), &[]);
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].zygosity, TwinZygosity::DZ);
    }
}
