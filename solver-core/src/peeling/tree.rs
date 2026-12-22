//! Junction-tree (clique-tree) message passing.
//!
//! The Elston–Stewart fast path used to require the raw factor graph to be a
//! forest. A couple with two or more children never is one: every child's
//! transmission factor shares both parents, so two siblings close a 4-cycle
//! and the gate fell back to one bucket elimination per query.
//!
//! The fix is the general form of the same algorithm. Replaying the min-size
//! elimination order symbolically gives one clique per elimination step;
//! linking each clique to the clique that eliminates the earliest variable of
//! its separator gives a clique tree (the running-intersection property holds
//! by construction). One collect (upward) and one distribute (downward) sweep
//! then produce every person's marginal and the couple joint at once, and the
//! calibrated beliefs also carry the partition function. A factor forest is
//! just the case where the cliques are tiny; a sibling 4-cycle only makes them
//! slightly larger. Consanguinity loops work too: the elimination is exact for
//! them, so their clique tree is.

use super::factor::{
    clone_factor, multiply_many, size_of, sum_out, Factor, FactorTooLarge, NumericIssues,
};

/// One elimination step, as a clique of the junction tree.
pub(super) struct Clique {
    /// The clique's variables, ascending: the union scope of the factors
    /// merged when its variable was eliminated.
    pub(super) vars: Vec<usize>,
    /// The variables shared with the parent, ascending: the scope of the
    /// message this clique sends upward (its union without the eliminated
    /// variable). The parent contains every one of them.
    separator: Vec<usize>,
    /// The clique that eliminates the earliest separator variable, or
    /// `usize::MAX` for a root.
    parent: usize,
    children: Vec<usize>,
}

pub(super) struct CliqueTree {
    pub(super) cliques: Vec<Clique>,
    /// The clique that eliminated each person.
    position: Vec<usize>,
    /// The component id of every clique.
    component_of: Vec<usize>,
    /// The number of connected components (clique-tree roots).
    pub(super) components: usize,
}

impl CliqueTree {
    /// Build the clique tree by replaying the bucket elimination's min-size
    /// order on scopes only.
    pub(super) fn build(factors: &[Factor], card: &[usize], person_count: usize) -> Self {
        // Same candidate discovery (pool order, then scope order) and same
        // strict-less tie-break as `eliminate`, but with adjacency lists so a
        // candidate's union costs its degree, not the whole pool.
        let mut pool: Vec<Option<Vec<usize>>> = factors
            .iter()
            .map(|factor| Some(factor.scope.clone()))
            .collect();
        let mut var_factors: Vec<Vec<usize>> = vec![Vec::new(); person_count];
        for (f, scope) in pool.iter().enumerate() {
            if let Some(scope) = scope {
                for &v in scope {
                    var_factors[v].push(f);
                }
            }
        }
        let mut position = vec![usize::MAX; person_count];
        let mut cliques: Vec<Vec<usize>> = Vec::new();
        let mut separators: Vec<Vec<usize>> = Vec::new();
        let mut mark = vec![usize::MAX; person_count];
        let mut seen = vec![usize::MAX; person_count];
        let mut stamp = 0usize;
        loop {
            // Candidates in pool order, exactly as the elimination finds them.
            stamp += 1;
            let mut candidates: Vec<usize> = Vec::new();
            for scope in pool.iter().flatten() {
                for &v in scope {
                    if seen[v] != stamp {
                        seen[v] = stamp;
                        candidates.push(v);
                    }
                }
            }
            if candidates.is_empty() {
                break;
            }
            let mut best = usize::MAX;
            let mut best_size = usize::MAX;
            let mut best_union: Vec<usize> = Vec::new();
            for &v in &candidates {
                stamp += 1;
                let mut union: Vec<usize> = Vec::new();
                for &f in &var_factors[v] {
                    let Some(scope) = &pool[f] else { continue };
                    for &x in scope {
                        if mark[x] != stamp {
                            mark[x] = stamp;
                            union.push(x);
                        }
                    }
                }
                let size = size_of(&union, card);
                if size < best_size {
                    best_size = size;
                    best = v;
                    best_union = union;
                }
            }

            let step = cliques.len();
            position[best] = step;
            let mut vars = best_union;
            vars.sort_unstable();
            let separator: Vec<usize> = vars.iter().copied().filter(|&v| v != best).collect();
            for &f in &var_factors[best] {
                pool[f] = None;
            }
            let new_index = pool.len();
            pool.push(Some(separator.clone()));
            for &v in &separator {
                var_factors[v].push(new_index);
            }
            cliques.push(vars);
            separators.push(separator);
        }

        // The parent is the clique that eliminates the earliest variable left
        // in the separator. It contains the whole separator: the elimination
        // merged every factor sharing that variable, the separator factor
        // included.
        let mut parent = vec![usize::MAX; cliques.len()];
        for (i, separator) in separators.iter().enumerate() {
            let mut chosen = usize::MAX;
            let mut chosen_position = usize::MAX;
            for &v in separator {
                if position[v] < chosen_position {
                    chosen_position = position[v];
                    chosen = position[v];
                }
            }
            parent[i] = chosen;
        }
        let mut children: Vec<Vec<usize>> = vec![Vec::new(); cliques.len()];
        for (i, &p) in parent.iter().enumerate() {
            if p != usize::MAX {
                children[p].push(i);
            }
        }
        // Component ids from the roots. Descending order visits a parent
        // before its children (parent index > child index), so one pass is
        // enough.
        let mut component_of = vec![0usize; cliques.len()];
        let mut components = 0usize;
        for c in (0..cliques.len()).rev() {
            let p = parent[c];
            if p == usize::MAX {
                component_of[c] = components;
                components += 1;
            } else {
                component_of[c] = component_of[p];
            }
        }

        let mut built = Vec::with_capacity(cliques.len());
        for (i, vars) in cliques.into_iter().enumerate() {
            built.push(Clique {
                vars,
                separator: separators[i].clone(),
                parent: parent[i],
                children: children[i].clone(),
            });
        }
        Self {
            cliques: built,
            position,
            component_of,
            components,
        }
    }

    /// The first clique containing every variable in `wanted`.
    fn clique_containing(&self, wanted: &[usize]) -> Option<usize> {
        self.cliques
            .iter()
            .position(|clique| wanted.iter().all(|v| clique.vars.contains(v)))
    }
}

/// The result of one collect + distribute sweep.
pub(super) struct Calibration {
    /// Per person, the summed-out clique belief: unnormalised weights that sum
    /// to the person's component partition function.
    pub(super) beliefs: Vec<Vec<f64>>,
    /// The component id of each person.
    pub(super) component: Vec<usize>,
    /// The partition function of each component, read from the beliefs.
    pub(super) component_z: Vec<f64>,
    /// The calibrated joint of the requested pair, when both people share a
    /// clique. `None` means the caller must run its targeted elimination.
    pub(super) joint: Option<Factor>,
}

/// One collect (upward) and one distribute (downward) sweep over the clique
/// tree: every clique sends exactly one message to its parent and receives
/// exactly one from it, so all beliefs come out of a single two-pass run.
///
/// `Ok(None)` means a message or belief entry overflowed or underflowed: the
/// caller falls back to one exact elimination per query instead of trusting
/// non-finite beliefs.
pub(super) fn calibrate(
    tree: &CliqueTree,
    factors: &[Factor],
    card: &[usize],
    person_count: usize,
    limit: usize,
    joint_pair: Option<(usize, usize)>,
) -> Result<Option<Calibration>, FactorTooLarge> {
    let clique_count = tree.cliques.len();
    if clique_count == 0 {
        // No factors at all: every assignment weighs one.
        let beliefs: Vec<Vec<f64>> = card.iter().map(|&size| vec![1.0; size]).collect();
        let component_z = if person_count > 0 {
            beliefs[0].iter().sum()
        } else {
            1.0
        };
        return Ok(Some(Calibration {
            beliefs,
            component: vec![0; person_count],
            component_z: vec![component_z],
            joint: None,
        }));
    }
    let mut issues = NumericIssues::default();

    // Assign every factor to the clique that eliminates the earliest variable
    // in its scope. That clique contains the whole scope (the factor was in
    // the pool at that step), and every clique receives at least the factor
    // that created it, so the initial potential of a clique is the product of
    // the factors assigned to it.
    let mut assigned: Vec<Vec<usize>> = vec![Vec::new(); clique_count];
    for (f, factor) in factors.iter().enumerate() {
        let mut target = usize::MAX;
        let mut target_position = usize::MAX;
        for &v in &factor.scope {
            if tree.position[v] < target_position {
                target_position = tree.position[v];
                target = target_position;
            }
        }
        if target != usize::MAX {
            assigned[target].push(f);
        }
    }
    let mut potentials: Vec<Factor> = Vec::with_capacity(clique_count);
    for selected in &assigned {
        let parts: Vec<Factor> = selected
            .iter()
            .map(|&f| clone_factor(&factors[f]))
            .collect();
        potentials.push(multiply_many(
            &parts,
            card,
            person_count,
            limit,
            &mut issues,
        )?);
    }

    // Collect: children before parents. A clique's index is below its
    // parent's (the parent eliminates a later variable), so ascending order is
    // a post-order.
    let mut up: Vec<Option<Factor>> = (0..clique_count).map(|_| None).collect();
    for c in 0..clique_count {
        if tree.cliques[c].parent == usize::MAX {
            continue;
        }
        let mut parts: Vec<Factor> = vec![clone_factor(&potentials[c])];
        for &child in &tree.cliques[c].children {
            if let Some(message) = &up[child] {
                parts.push(clone_factor(message));
            }
        }
        let merged = multiply_many(&parts, card, person_count, limit, &mut issues)?;
        let separator = &tree.cliques[c].separator;
        let others: Vec<usize> = merged
            .scope
            .iter()
            .copied()
            .filter(|v| !separator.contains(v))
            .collect();
        let mut message = merged;
        for v in others {
            message = sum_out(&message, v, card, person_count, &mut issues);
        }
        up[c] = Some(message);
    }

    // Distribute: parents before children, i.e. descending index.
    let mut down: Vec<Option<Factor>> = (0..clique_count).map(|_| None).collect();
    for c in (0..clique_count).rev() {
        let parent = tree.cliques[c].parent;
        if parent == usize::MAX {
            continue;
        }
        let mut parts: Vec<Factor> = vec![clone_factor(&potentials[parent])];
        if let Some(message) = &down[parent] {
            parts.push(clone_factor(message));
        }
        for &sibling in &tree.cliques[parent].children {
            if sibling == c {
                continue;
            }
            if let Some(message) = &up[sibling] {
                parts.push(clone_factor(message));
            }
        }
        let merged = multiply_many(&parts, card, person_count, limit, &mut issues)?;
        let separator = &tree.cliques[c].separator;
        let others: Vec<usize> = merged
            .scope
            .iter()
            .copied()
            .filter(|v| !separator.contains(v))
            .collect();
        let mut message = merged;
        for v in others {
            message = sum_out(&message, v, card, person_count, &mut issues);
        }
        down[c] = Some(message);
    }

    // Every person's marginal is one calibrated clique belief summed down to
    // the person's variable.
    let joint_clique =
        joint_pair.and_then(|(a, b)| tree.clique_containing(&[a, b]).map(|c| (c, a, b)));
    let mut joint: Option<Factor> = None;
    let mut beliefs: Vec<Vec<f64>> = Vec::with_capacity(person_count);
    for v in 0..person_count {
        let c = tree.position[v];
        let mut parts: Vec<Factor> = vec![clone_factor(&potentials[c])];
        if let Some(message) = &down[c] {
            parts.push(clone_factor(message));
        }
        for &child in &tree.cliques[c].children {
            if let Some(message) = &up[child] {
                parts.push(clone_factor(message));
            }
        }
        let merged = multiply_many(&parts, card, person_count, limit, &mut issues)?;
        if let Some((clique, a, b)) = joint_clique {
            if clique == c {
                let mut reduced = clone_factor(&merged);
                let others: Vec<usize> = reduced
                    .scope
                    .iter()
                    .copied()
                    .filter(|&x| x != a && x != b)
                    .collect();
                for x in others {
                    reduced = sum_out(&reduced, x, card, person_count, &mut issues);
                }
                joint = Some(reduced);
            }
        }
        let others: Vec<usize> = merged.scope.iter().copied().filter(|&x| x != v).collect();
        let mut reduced = merged;
        for x in others {
            reduced = sum_out(&reduced, x, card, person_count, &mut issues);
        }
        beliefs.push(reduced.table);
    }

    // Component ids come from the tree; the first person seen in a component
    // carries that component's total in its belief.
    let component: Vec<usize> = (0..person_count)
        .map(|v| tree.component_of[tree.position[v]])
        .collect();
    let mut component_z = vec![0.0; tree.components];
    let mut filled = vec![false; tree.components];
    for v in 0..person_count {
        let c = component[v];
        if !filled[c] {
            filled[c] = true;
            component_z[c] = beliefs[v].iter().sum();
        }
    }

    if issues.degraded {
        return Ok(None);
    }
    Ok(Some(Calibration {
        beliefs,
        component,
        component_z,
        joint,
    }))
}
