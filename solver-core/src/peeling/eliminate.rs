//! Variable elimination over the factor graph.
//!
//! The same greedy min-size order serves tree pedigrees and consanguinity
//! loops: the variable whose merge would allocate the smallest table is summed
//! out next, until only the kept variables remain. One loop drives both
//! arithmetics: `eliminate` runs on linear tables, and `eliminate_log` runs the
//! same order in log space when a linear table lost entries to underflow or
//! overflow.
//!
//! The order is maintained with variable-to-factor adjacency lists: the scope
//! a candidate would merge is the union of the scopes of the factors that
//! contain it, so it costs the candidate's degree instead of a rescan of the
//! whole pool.

use std::collections::HashSet;

use super::factor::{
    clone_factor, multiply_many, multiply_many_log, size_of, sum_out, sum_out_log, Factor,
    FactorTooLarge, NumericIssues,
};

/// The shrinking factor pool plus the variable-to-factor adjacency lists.
///
/// Factor slots are never reused: a removed factor becomes a `None` tombstone
/// (dropping its table) and a reduced factor is appended, so ascending slot
/// order is exactly the pool order the greedy choice has always scanned. The
/// chosen variable, and therefore every number computed from it, is identical
/// to the rescanning version.
struct Pool {
    factors: Vec<Option<Factor>>,
    var_factors: Vec<Vec<usize>>,
    card: Vec<usize>,
    mark: Vec<usize>,
    seen: Vec<usize>,
    stamp: usize,
}

impl Pool {
    fn new(factors: &[Factor], card: &[usize], person_count: usize) -> Self {
        let mut var_factors: Vec<Vec<usize>> = vec![Vec::new(); person_count];
        let mut pool: Vec<Option<Factor>> = Vec::with_capacity(factors.len());
        for (f, factor) in factors.iter().enumerate() {
            for &v in &factor.scope {
                var_factors[v].push(f);
            }
            pool.push(Some(clone_factor(factor)));
        }
        Self {
            factors: pool,
            var_factors,
            card: card.to_vec(),
            mark: vec![usize::MAX; person_count],
            seen: vec![usize::MAX; person_count],
            stamp: 0,
        }
    }

    /// The next variable to eliminate and the factors that contain it, in
    /// pool order.
    ///
    /// Candidates are discovered in pool order and the first strictly
    /// smallest union wins, exactly like the pool rescan this replaces.
    fn next(&mut self, keep: &HashSet<usize>) -> Option<(usize, Vec<usize>)> {
        self.stamp += 1;
        let mut candidates: Vec<usize> = Vec::new();
        for factor in self.factors.iter().flatten() {
            for &v in &factor.scope {
                if keep.contains(&v) {
                    continue;
                }
                if self.seen[v] != self.stamp {
                    self.seen[v] = self.stamp;
                    candidates.push(v);
                }
            }
        }
        if candidates.is_empty() {
            return None;
        }
        let mut best = usize::MAX;
        let mut best_size = usize::MAX;
        for &v in &candidates {
            self.stamp += 1;
            let mut union: Vec<usize> = Vec::new();
            for &f in &self.var_factors[v] {
                let Some(factor) = &self.factors[f] else {
                    continue;
                };
                for &x in &factor.scope {
                    if self.mark[x] != self.stamp {
                        self.mark[x] = self.stamp;
                        union.push(x);
                    }
                }
            }
            let size = size_of(&union, &self.card);
            if size < best_size {
                best_size = size;
                best = v;
            }
        }
        let involved: Vec<usize> = self.var_factors[best]
            .iter()
            .copied()
            .filter(|&f| self.factors[f].is_some())
            .collect();
        Some((best, involved))
    }

    /// The factors about to be merged, in pool order.
    fn selected(&self, involved: &[usize]) -> Vec<Factor> {
        involved
            .iter()
            .filter_map(|&f| self.factors[f].as_ref())
            .map(clone_factor)
            .collect()
    }

    /// Remove the merged factors and append their reduced product.
    fn replace(&mut self, involved: &[usize], reduced: Factor) {
        for &f in involved {
            self.factors[f] = None;
        }
        let index = self.factors.len();
        for &v in &reduced.scope {
            self.var_factors[v].push(index);
        }
        self.factors.push(Some(reduced));
    }

    /// The remaining factors, in pool order.
    fn finish(self) -> Vec<Factor> {
        self.factors.into_iter().flatten().collect()
    }
}

/// Which arithmetic the elimination runs in.
///
/// Ordering and pooling are shared; only the table operations differ. Linear
/// tables also report numeric issues (an entry lost to underflow or overflow)
/// so the caller can rerun the same graph in log space.
enum Space<'a> {
    Linear(&'a mut NumericIssues),
    Log,
}

impl Space<'_> {
    fn multiply(
        &mut self,
        factors: &[Factor],
        card: &[usize],
        person_count: usize,
        limit: usize,
    ) -> Result<Factor, FactorTooLarge> {
        match self {
            Space::Linear(issues) => multiply_many(factors, card, person_count, limit, issues),
            Space::Log => multiply_many_log(factors, card, person_count, limit),
        }
    }

    fn sum_out(
        &mut self,
        factor: &Factor,
        variable: usize,
        card: &[usize],
        person_count: usize,
    ) -> Factor {
        match self {
            Space::Linear(issues) => sum_out(factor, variable, card, person_count, issues),
            Space::Log => sum_out_log(factor, variable, card, person_count),
        }
    }
}

/// One elimination loop: pick the next variable, merge its factors, sum it
/// out, repeat until only `keep` remains, then merge what is left.
fn run(
    space: &mut Space<'_>,
    factors: &[Factor],
    keep: &HashSet<usize>,
    card: &[usize],
    person_count: usize,
    limit: usize,
) -> Result<Factor, FactorTooLarge> {
    let mut pool = Pool::new(factors, card, person_count);
    while let Some((best, involved)) = pool.next(keep) {
        let selected = pool.selected(&involved);
        let merged = space.multiply(&selected, card, person_count, limit)?;
        let reduced = space.sum_out(&merged, best, card, person_count);
        pool.replace(&involved, reduced);
    }
    space.multiply(&pool.finish(), card, person_count, limit)
}

pub(super) fn eliminate_log(
    factors: &[Factor],
    keep: &HashSet<usize>,
    card: &[usize],
    person_count: usize,
    limit: usize,
) -> Result<Factor, FactorTooLarge> {
    run(&mut Space::Log, factors, keep, card, person_count, limit)
}

pub(super) fn eliminate(
    factors: &[Factor],
    keep: &HashSet<usize>,
    card: &[usize],
    person_count: usize,
    limit: usize,
    issues: &mut NumericIssues,
) -> Result<Factor, FactorTooLarge> {
    run(
        &mut Space::Linear(issues),
        factors,
        keep,
        card,
        person_count,
        limit,
    )
}
