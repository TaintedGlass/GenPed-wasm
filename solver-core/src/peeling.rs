//! Exact factor-graph peeling: the replacement for exhaustive enumeration.
//!
//! The old solver visited every complete genotype assignment (`g^n`). This
//! module builds one base factor per person (founder prior or transmission),
//! one phenotype factor per person, and sums people out in a good order. Tree
//! pedigrees peel directly; consanguinity loops are handled by the same
//! variable elimination, which is exact for a cyclic factor graph too.
//!
//! Genotype states are indices into a small per-person space; tables are
//! `f64`. The quantities returned match the old search: the marginal
//! likelihood `z`, unnormalised marginals, the couple joint, and the number of
//! non-zero-weight complete assignments.

use std::collections::{HashMap, HashSet};

use crate::model::{InheritanceMode, Person, Sex, SolverConfig};
use crate::modes::{
    evidence_likelihood, founder_prior_for, genotypes_for, has_disease_allele, is_at_risk,
    log_evidence_likelihood, transmission,
};

/// The default largest intermediate factor table, in entries.
///
/// This is a memory cap, not a reporting threshold: the size of the next table
/// is computed first, and a table above the cap is refused instead of being
/// allocated. A refused solve returns a structured too-complex result
/// (`truncated` plus a reason) rather than exhausting the worker's memory.
/// `PeelOptions::max_factor_entries` overrides it. The size arithmetic
/// saturates, so on a 32-bit target it cannot wrap to a small table that the
/// state indexing would then read wrongly.
pub const MAX_FACTOR_ENTRIES: usize = 8_000_000;

/// A factor table that would have been allocated above the memory cap.
#[derive(Debug, Clone, Copy)]
struct FactorTooLarge {
    entries: usize,
    limit: usize,
}

fn factor_too_large_reason(entries: usize, limit: usize) -> String {
    format!(
        "The exact answer needs a factor table of {} entries, above the {}-entry memory cap.",
        format_count(entries),
        format_count(limit)
    )
}

/// Thousands separators, matching the TypeScript engine's `toLocaleString`.
fn format_count(value: usize) -> String {
    let digits = value.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

pub struct PeelOptions<'a> {
    pub ignore_phenotypes: HashSet<&'a str>,
    pub accumulate: Vec<String>,
    pub accumulate_joint: Vec<String>,
    /// One record per declared marker. Empty means the phenotype is the only
    /// evidence the model sees.
    pub evidence: &'a [crate::model::MarkerEvidence],
    /// Only the likelihood is wanted: skip the marginal and joint queries and
    /// the exact support count. `marginals` and `joint` are then empty and
    /// `valid_assignments` is zero; read `z`/`log_z`.
    pub likelihood_only: bool,
    /// Largest intermediate factor table allowed, in entries. A table above
    /// it is refused before allocation, and the result is marked `truncated`
    /// and `too_complex` with a reason.
    pub max_factor_entries: usize,
    /// Pairs of person indices that must hold the same genotype, as
    /// monozygotic twins do. Overlapping pairs are one zygote: the pairs are
    /// joined into connected groups, one member of each group keeps its base
    /// factor and the others' are skipped (the equality factors fix them).
    /// Both phenotype/evidence factors stay, and one 0/1 equality factor is
    /// added over each pair. Equality compares genotype *labels*, so an
    /// unknown-sex twin with a larger space can still equal a known-sex
    /// co-twin. A known-sex member is the one kept when a group has one: the
    /// shared zygote's sex is fixed by the co-twin, and the unknown member's
    /// half prior would double it. Otherwise the smallest index is kept, so
    /// the choice does not depend on person order. A pair naming a person who
    /// does not exist is ignored.
    pub same_genotype_pairs: Vec<(usize, usize)>,
}

impl<'a> PeelOptions<'a> {
    pub fn empty() -> Self {
        Self {
            ignore_phenotypes: HashSet::new(),
            accumulate: Vec::new(),
            accumulate_joint: Vec::new(),
            evidence: &[],
            likelihood_only: false,
            max_factor_entries: MAX_FACTOR_ENTRIES,
            same_genotype_pairs: Vec::new(),
        }
    }
}

pub struct PeelResult {
    /// The marginal likelihood, `exp(log_z)`: it underflows to zero on data
    /// extreme enough to need the log-space fallback. Read `log_z` for
    /// feasibility and model comparison.
    pub z: f64,
    /// The marginal likelihood as a natural log; -Infinity when impossible.
    pub log_z: f64,
    /// True when `z` underflowed and the fallback ran: the marginals and joint
    /// are then already normalised probabilities, not unnormalised weights.
    ///
    /// A single bucket whose linear query lost entries is redone in log space
    /// and comes back normalised even when this is false; consumers that need a
    /// probability per bucket renormalise it themselves.
    pub marginals_normalized: bool,
    pub valid_assignments: u64,
    pub truncated: bool,
    /// True when a factor table above the memory cap was refused.
    pub too_complex: bool,
    /// Why the answer is partial, when it is.
    pub truncation_reason: Option<String>,
    pub joint: HashMap<String, f64>,
    pub marginals: HashMap<String, HashMap<String, f64>>,
}

impl PeelResult {
    pub fn empty() -> Self {
        Self {
            z: 0.0,
            log_z: f64::NEG_INFINITY,
            marginals_normalized: false,
            valid_assignments: 0,
            truncated: false,
            too_complex: false,
            truncation_reason: None,
            joint: HashMap::new(),
            marginals: HashMap::new(),
        }
    }
}

struct Factor {
    scope: Vec<usize>,
    table: Vec<f64>,
}

/// Set when a linear table lost entries: a product underflowed to zero with
/// every input positive, or an entry overflowed to Infinity or NaN.
///
/// The final `z` can still look ordinary after such a loss, so the caller
/// reruns the graph in log space whenever this is set instead of trusting `z`
/// alone.
#[derive(Default)]
struct NumericIssues {
    degraded: bool,
}

fn size_of(scope: &[usize], card: &[usize]) -> usize {
    // Saturate instead of wrapping: an overflowing product means the factor is
    // impossibly large, and a wrapped small value would allocate a short table
    // that the state indexing then reads out of bounds.
    scope
        .iter()
        .try_fold(1usize, |size, &v| size.checked_mul(card[v]))
        .unwrap_or(usize::MAX)
}

fn strides_of(scope: &[usize], card: &[usize]) -> Vec<usize> {
    // Saturate exactly like `size_of`: an overflowing stride means the table
    // is impossibly large, and callers that cap-check `size_of` first already
    // refuse it, so a saturated stride is never used to index a capped table.
    // Wrapping instead could produce a short stride on an uncapped path and
    // read out of bounds.
    let mut strides = vec![1usize; scope.len()];
    let mut stride = 1usize;
    for k in (0..scope.len()).rev() {
        strides[k] = stride;
        stride = stride.saturating_mul(card[scope[k]]);
    }
    strides
}

fn build_factor<F>(scope: Vec<usize>, card: &[usize], person_count: usize, fill: F) -> Factor
where
    F: Fn(&[i32]) -> f64,
{
    let mut sorted = scope;
    sorted.sort_unstable();
    sorted.dedup();
    let table_len = size_of(&sorted, card);
    let strides = strides_of(&sorted, card);
    let mut states = vec![-1i32; person_count];
    let mut table = vec![0.0f64; table_len];
    for (index, slot) in table.iter_mut().enumerate() {
        let mut rest = index;
        for k in 0..sorted.len() {
            let value = rest / strides[k];
            states[sorted[k]] = value as i32;
            rest -= value * strides[k];
        }
        *slot = fill(&states);
    }
    Factor {
        scope: sorted,
        table,
    }
}

fn multiply_many(
    factors: &[Factor],
    card: &[usize],
    person_count: usize,
    limit: usize,
    issues: &mut NumericIssues,
) -> Result<Factor, FactorTooLarge> {
    if factors.is_empty() {
        return Ok(Factor {
            scope: Vec::new(),
            table: vec![1.0],
        });
    }
    if factors.len() == 1 {
        return Ok(Factor {
            scope: factors[0].scope.clone(),
            table: factors[0].table.clone(),
        });
    }

    let mut union: Vec<usize> = Vec::new();
    for factor in factors {
        for &v in &factor.scope {
            if !union.contains(&v) {
                union.push(v);
            }
        }
    }
    union.sort_unstable();
    let table_len = size_of(&union, card);
    if table_len > limit {
        return Err(FactorTooLarge {
            entries: table_len,
            limit,
        });
    }
    let strides = strides_of(&union, card);
    let local_strides: Vec<Vec<usize>> = factors
        .iter()
        .map(|factor| strides_of(&factor.scope, card))
        .collect();
    let mut states = vec![-1i32; person_count];
    let mut table = vec![0.0f64; table_len];

    for (index, slot) in table.iter_mut().enumerate() {
        let mut rest = index;
        for k in 0..union.len() {
            let value = rest / strides[k];
            states[union[k]] = value as i32;
            rest -= value * strides[k];
        }
        let mut product = 1.0;
        for (f, factor) in factors.iter().enumerate() {
            let mut local = 0usize;
            for k in 0..factor.scope.len() {
                local += states[factor.scope[k]] as usize * local_strides[f][k];
            }
            let value = factor.table[local];
            product *= value;
            if !product.is_finite() {
                // Infinity or NaN poisons every belief and joint entry built
                // from it.
                issues.degraded = true;
                break;
            }
            if product == 0.0 {
                // A genuine zero is a genuine zero, but a positive product that
                // became zero underflowed: the terms it dropped are gone for
                // good.
                if value > 0.0 {
                    issues.degraded = true;
                }
                break;
            }
        }
        *slot = product;
    }

    Ok(Factor {
        scope: union,
        table,
    })
}

fn sum_out(
    factor: &Factor,
    variable: usize,
    card: &[usize],
    person_count: usize,
    issues: &mut NumericIssues,
) -> Factor {
    let scope: Vec<usize> = factor
        .scope
        .iter()
        .copied()
        .filter(|&v| v != variable)
        .collect();
    let table_len = size_of(&scope, card);
    let strides = strides_of(&scope, card);
    let local_strides = strides_of(&factor.scope, card);
    let mut states = vec![-1i32; person_count];
    let mut table = vec![0.0f64; table_len];

    for (index, slot) in table.iter_mut().enumerate() {
        let mut rest = index;
        for k in 0..scope.len() {
            let value = rest / strides[k];
            states[scope[k]] = value as i32;
            rest -= value * strides[k];
        }
        let mut sum = 0.0;
        for s in 0..card[variable] {
            states[variable] = s as i32;
            let mut local = 0usize;
            for k in 0..factor.scope.len() {
                local += states[factor.scope[k]] as usize * local_strides[k];
            }
            sum += factor.table[local];
        }
        if !sum.is_finite() {
            issues.degraded = true;
        }
        *slot = sum;
    }

    Factor { scope, table }
}

/* ------------------------------------------------------------------ */
/* Log-space fallback                                                  */
/* ------------------------------------------------------------------ */

// The linear tables above underflow on extreme data: 1100 markers at error
// 0.5 multiply to 0.5^1100, which is below the smallest double, so a possible
// model reads as `z = 0` and is reported RuledOut. When that happens the same
// factor graph is eliminated again with every table holding natural logs
// (impossible states are -Infinity): products become sums and sums become
// log-sum-exp. The fallback only runs when the linear answer is zero, so every
// ordinary solve keeps the exact numbers the fixtures pin.

/// Like `build_factor`, but `fill` returns a natural log (or -Infinity).
fn build_log_factor<F>(scope: Vec<usize>, card: &[usize], person_count: usize, fill: F) -> Factor
where
    F: Fn(&[i32]) -> f64,
{
    let mut sorted = scope;
    sorted.sort_unstable();
    sorted.dedup();
    let table_len = size_of(&sorted, card);
    let strides = strides_of(&sorted, card);
    let mut states = vec![-1i32; person_count];
    let mut table = vec![0.0f64; table_len];
    for (index, slot) in table.iter_mut().enumerate() {
        let mut rest = index;
        for k in 0..sorted.len() {
            let value = rest / strides[k];
            states[sorted[k]] = value as i32;
            rest -= value * strides[k];
        }
        *slot = fill(&states);
    }
    Factor {
        scope: sorted,
        table,
    }
}

fn multiply_many_log(
    factors: &[Factor],
    card: &[usize],
    person_count: usize,
    limit: usize,
) -> Result<Factor, FactorTooLarge> {
    if factors.is_empty() {
        return Ok(Factor {
            scope: Vec::new(),
            table: vec![0.0],
        });
    }
    if factors.len() == 1 {
        return Ok(Factor {
            scope: factors[0].scope.clone(),
            table: factors[0].table.clone(),
        });
    }

    let mut union: Vec<usize> = Vec::new();
    for factor in factors {
        for &v in &factor.scope {
            if !union.contains(&v) {
                union.push(v);
            }
        }
    }
    union.sort_unstable();
    let table_len = size_of(&union, card);
    if table_len > limit {
        return Err(FactorTooLarge {
            entries: table_len,
            limit,
        });
    }
    let strides = strides_of(&union, card);
    let local_strides: Vec<Vec<usize>> = factors
        .iter()
        .map(|factor| strides_of(&factor.scope, card))
        .collect();
    let mut states = vec![-1i32; person_count];
    let mut table = vec![0.0f64; table_len];

    for (index, slot) in table.iter_mut().enumerate() {
        let mut rest = index;
        for k in 0..union.len() {
            let value = rest / strides[k];
            states[union[k]] = value as i32;
            rest -= value * strides[k];
        }
        let mut product = 0.0; // log(1)
        for (f, factor) in factors.iter().enumerate() {
            let mut local = 0usize;
            for k in 0..factor.scope.len() {
                local += states[factor.scope[k]] as usize * local_strides[f][k];
            }
            product += factor.table[local];
            if product == f64::NEG_INFINITY {
                break;
            }
        }
        *slot = product;
    }

    Ok(Factor {
        scope: union,
        table,
    })
}

fn sum_out_log(factor: &Factor, variable: usize, card: &[usize], person_count: usize) -> Factor {
    let scope: Vec<usize> = factor
        .scope
        .iter()
        .copied()
        .filter(|&v| v != variable)
        .collect();
    let table_len = size_of(&scope, card);
    let strides = strides_of(&scope, card);
    let local_strides = strides_of(&factor.scope, card);
    let mut states = vec![-1i32; person_count];
    let mut table = vec![0.0f64; table_len];

    for (index, slot) in table.iter_mut().enumerate() {
        let mut rest = index;
        for k in 0..scope.len() {
            let value = rest / strides[k];
            states[scope[k]] = value as i32;
            rest -= value * strides[k];
        }
        // log-sum-exp over the eliminated variable: max first, then the sum.
        let mut max = f64::NEG_INFINITY;
        for s in 0..card[variable] {
            states[variable] = s as i32;
            let mut local = 0usize;
            for k in 0..factor.scope.len() {
                local += states[factor.scope[k]] as usize * local_strides[k];
            }
            if factor.table[local] > max {
                max = factor.table[local];
            }
        }
        if max == f64::NEG_INFINITY {
            *slot = f64::NEG_INFINITY;
            continue;
        }
        let mut sum = 0.0;
        for s in 0..card[variable] {
            states[variable] = s as i32;
            let mut local = 0usize;
            for k in 0..factor.scope.len() {
                local += states[factor.scope[k]] as usize * local_strides[k];
            }
            let value = factor.table[local];
            if value != f64::NEG_INFINITY {
                sum += (value - max).exp();
            }
        }
        *slot = max + sum.ln();
    }

    Factor { scope, table }
}

fn eliminate_log(
    factors: &[Factor],
    keep: &HashSet<usize>,
    card: &[usize],
    person_count: usize,
    limit: usize,
) -> (Result<Factor, FactorTooLarge>, bool) {
    let mut pool: Vec<Factor> = factors
        .iter()
        .map(|f| Factor {
            scope: f.scope.clone(),
            table: f.table.clone(),
        })
        .collect();
    let truncated = false;

    loop {
        let mut candidates: Vec<usize> = Vec::new();
        for factor in &pool {
            for &v in &factor.scope {
                if !keep.contains(&v) && !candidates.contains(&v) {
                    candidates.push(v);
                }
            }
        }
        if candidates.is_empty() {
            break;
        }

        let mut best = candidates[0];
        let mut best_size = usize::MAX;
        for &v in &candidates {
            let mut union: Vec<usize> = Vec::new();
            for factor in &pool {
                if factor.scope.contains(&v) {
                    for &x in &factor.scope {
                        if !union.contains(&x) {
                            union.push(x);
                        }
                    }
                }
            }
            let size = size_of(&union, card);
            if size < best_size {
                best_size = size;
                best = v;
            }
        }

        let involved: Vec<usize> = pool
            .iter()
            .enumerate()
            .filter(|(_, f)| f.scope.contains(&best))
            .map(|(i, _)| i)
            .collect();
        let selected: Vec<Factor> = involved.iter().map(|&i| clone_factor(&pool[i])).collect();
        let merged = match multiply_many_log(&selected, card, person_count, limit) {
            Ok(merged) => merged,
            Err(error) => return (Err(error), truncated),
        };
        let reduced = sum_out_log(&merged, best, card, person_count);
        let mut next: Vec<Factor> = Vec::with_capacity(pool.len() - involved.len() + 1);
        for (i, factor) in pool.into_iter().enumerate() {
            if !involved.contains(&i) {
                next.push(factor);
            }
        }
        next.push(reduced);
        pool = next;
    }

    (
        multiply_many_log(&pool, card, person_count, limit),
        truncated,
    )
}

/// The support of a log factor as a linear 0/1 factor, for the exact count.
fn to_support_factor(factor: &Factor) -> Factor {
    Factor {
        scope: factor.scope.clone(),
        table: factor
            .table
            .iter()
            .map(|&x| if x == f64::NEG_INFINITY { 0.0 } else { 1.0 })
            .collect(),
    }
}

fn eliminate(
    factors: &[Factor],
    keep: &HashSet<usize>,
    card: &[usize],
    person_count: usize,
    limit: usize,
    issues: &mut NumericIssues,
) -> (Result<Factor, FactorTooLarge>, bool) {
    let mut pool: Vec<Factor> = factors
        .iter()
        .map(|f| Factor {
            scope: f.scope.clone(),
            table: f.table.clone(),
        })
        .collect();
    let truncated = false;

    loop {
        let mut candidates: Vec<usize> = Vec::new();
        for factor in &pool {
            for &v in &factor.scope {
                if !keep.contains(&v) && !candidates.contains(&v) {
                    candidates.push(v);
                }
            }
        }
        if candidates.is_empty() {
            break;
        }

        let mut best = candidates[0];
        let mut best_size = usize::MAX;
        for &v in &candidates {
            let mut union: Vec<usize> = Vec::new();
            for factor in &pool {
                if factor.scope.contains(&v) {
                    for &x in &factor.scope {
                        if !union.contains(&x) {
                            union.push(x);
                        }
                    }
                }
            }
            let size = size_of(&union, card);
            if size < best_size {
                best_size = size;
                best = v;
            }
        }

        let involved: Vec<usize> = pool
            .iter()
            .enumerate()
            .filter(|(_, f)| f.scope.contains(&best))
            .map(|(i, _)| i)
            .collect();
        let selected: Vec<Factor> = involved.iter().map(|&i| clone_factor(&pool[i])).collect();
        let merged = match multiply_many(&selected, card, person_count, limit, issues) {
            Ok(merged) => merged,
            Err(error) => return (Err(error), truncated),
        };
        let reduced = sum_out(&merged, best, card, person_count, issues);
        let mut next: Vec<Factor> = Vec::with_capacity(pool.len() - involved.len() + 1);
        for (i, factor) in pool.into_iter().enumerate() {
            if !involved.contains(&i) {
                next.push(factor);
            }
        }
        next.push(reduced);
        pool = next;
    }

    (
        multiply_many(&pool, card, person_count, limit, issues),
        truncated,
    )
}

fn clone_factor(factor: &Factor) -> Factor {
    Factor {
        scope: factor.scope.clone(),
        table: factor.table.clone(),
    }
}

fn count_factor(factor: &Factor) -> Factor {
    Factor {
        scope: factor.scope.clone(),
        table: factor
            .table
            .iter()
            .map(|&x| if x > 0.0 { 1.0 } else { 0.0 })
            .collect(),
    }
}

/// The counted assignments as the report carries them.
///
/// The elimination counts in `f64`, so the value is exact only below 2^53:
/// above it the double has already lost the low digits and this `u64` merely
/// records the rounded value. A count beyond `u64::MAX` saturates.
pub fn assignment_count(count: f64) -> u64 {
    if count >= u64::MAX as f64 {
        u64::MAX
    } else {
        count.round() as u64
    }
}

fn is_forest(factors: &[Factor], person_count: usize) -> bool {
    let total = person_count + factors.len();
    let mut parent: Vec<usize> = (0..total).collect();
    fn find(parent: &mut [usize], mut x: usize) -> usize {
        let mut root = x;
        while parent[root] != root {
            root = parent[root];
        }
        while parent[x] != root {
            let next = parent[x];
            parent[x] = root;
            x = next;
        }
        root
    }
    for (f, factor) in factors.iter().enumerate() {
        let a = person_count + f;
        for &v in &factor.scope {
            let ra = find(&mut parent, a);
            let rb = find(&mut parent, v);
            if ra == rb {
                return false;
            }
            parent[ra] = rb;
        }
    }
    true
}

struct Beliefs {
    beliefs: Vec<Vec<f64>>,
    component: Vec<usize>,
}

#[allow(clippy::too_many_arguments)]
fn compute_message(
    from: usize,
    to: usize,
    factors: &[Factor],
    adjacency: &[Vec<usize>],
    messages: &HashMap<(usize, usize), Vec<f64>>,
    card: &[usize],
    person_count: usize,
    limit: usize,
    issues: &mut NumericIssues,
) -> Result<Vec<f64>, FactorTooLarge> {
    if from >= person_count {
        // Factor → variable: multiply the factor by every other variable's
        // message into it, then sum the other variables out.
        let f = from - person_count;
        let mut parts = vec![clone_factor(&factors[f])];
        for &u in &factors[f].scope {
            if u == to {
                continue;
            }
            let table = messages
                .get(&(u, from))
                .cloned()
                .unwrap_or_else(|| vec![1.0; card[u]]);
            parts.push(Factor {
                scope: vec![u],
                table,
            });
        }
        let mut merged = multiply_many(&parts, card, person_count, limit, issues)?;
        let others: Vec<usize> = merged.scope.iter().copied().filter(|&v| v != to).collect();
        for u in others {
            merged = sum_out(&merged, u, card, person_count, issues);
        }
        Ok(merged.table)
    } else {
        // Variable → factor: product of every other neighbouring factor's message.
        let mut out = vec![1.0; card[from]];
        for &g in &adjacency[from] {
            if g == to {
                continue;
            }
            if let Some(incoming) = messages.get(&(g, from)) {
                for (slot, value) in out.iter_mut().zip(incoming.iter()) {
                    *slot *= *value;
                    if !slot.is_finite() {
                        issues.degraded = true;
                    }
                }
            }
        }
        Ok(out)
    }
}

/// Sum-product message passing on a factor forest: one upward and one
/// downward sweep produce every marginal at once.
///
/// `Ok(None)` means a message or belief entry overflowed or underflowed: the
/// caller falls back to one exact elimination per query instead of trusting
/// non-finite beliefs.
fn message_beliefs(
    factors: &[Factor],
    card: &[usize],
    person_count: usize,
    limit: usize,
) -> Result<Option<Beliefs>, FactorTooLarge> {
    let mut issues = NumericIssues::default();
    let factor_count = factors.len();
    let total = person_count + factor_count;
    let mut adjacency: Vec<Vec<usize>> = vec![Vec::new(); total];
    for (f, factor) in factors.iter().enumerate() {
        let node = person_count + f;
        for &v in &factor.scope {
            adjacency[v].push(node);
            adjacency[node].push(v);
        }
    }

    let mut messages: HashMap<(usize, usize), Vec<f64>> = HashMap::new();
    let mut parent = vec![usize::MAX; total];
    let mut component = vec![usize::MAX; total];
    let mut order = Vec::with_capacity(total);
    let mut visited = vec![false; total];
    let mut component_id = 0usize;

    for start in 0..total {
        if visited[start] {
            continue;
        }
        visited[start] = true;
        component[start] = component_id;
        let mut queue = std::collections::VecDeque::new();
        queue.push_back(start);
        while let Some(node) = queue.pop_front() {
            order.push(node);
            for &neighbour in &adjacency[node] {
                if visited[neighbour] {
                    continue;
                }
                visited[neighbour] = true;
                component[neighbour] = component_id;
                parent[neighbour] = node;
                queue.push_back(neighbour);
            }
        }
        component_id += 1;
    }

    for i in (0..order.len()).rev() {
        let node = order[i];
        let p = parent[node];
        if p != usize::MAX {
            let table = compute_message(
                node,
                p,
                factors,
                &adjacency,
                &messages,
                card,
                person_count,
                limit,
                &mut issues,
            )?;
            messages.insert((node, p), table);
        }
    }
    for &node in &order {
        let p = parent[node];
        if p != usize::MAX {
            let table = compute_message(
                p,
                node,
                factors,
                &adjacency,
                &messages,
                card,
                person_count,
                limit,
                &mut issues,
            )?;
            messages.insert((p, node), table);
        }
    }

    let mut beliefs = Vec::with_capacity(person_count);
    for v in 0..person_count {
        let mut belief = vec![1.0; card[v]];
        for &neighbour in &adjacency[v] {
            if let Some(incoming) = messages.get(&(neighbour, v)) {
                for (slot, value) in belief.iter_mut().zip(incoming.iter()) {
                    *slot *= *value;
                    if !slot.is_finite() {
                        issues.degraded = true;
                    }
                }
            }
        }
        beliefs.push(belief);
    }

    if issues.degraded {
        return Ok(None);
    }
    Ok(Some(Beliefs { beliefs, component }))
}

fn base_weight(
    mode: InheritanceMode,
    sex: Sex,
    genotype: &str,
    mother: Option<&str>,
    father: Option<&str>,
    has_parent: bool,
    config: &SolverConfig,
) -> f64 {
    let weight = if has_parent {
        transmission(mode, genotype, mother, father, config)
    } else {
        founder_prior_for(
            mode,
            sex,
            genotype,
            config.allele_freq_q,
            config.founder_inbreeding.unwrap_or(0.0),
        )
    };
    if weight <= 0.0 {
        return 0.0;
    }
    if sex == Sex::Unknown
        && matches!(
            mode,
            InheritanceMode::XLinkedDominant
                | InheritanceMode::XLinkedRecessive
                | InheritanceMode::YLinked
        )
    {
        return weight * 0.5;
    }
    weight
}

fn phenotype_weight(
    mode: InheritanceMode,
    person: &Person,
    genotype: &str,
    config: &SolverConfig,
) -> f64 {
    if person.obligate_carrier && !has_disease_allele(mode, genotype) {
        return 0.0;
    }
    let prob_affected = if is_at_risk(mode, genotype) {
        config.penetrance
    } else {
        config.phenocopy_rate
    };
    match person.affected {
        Some(true) => prob_affected,
        Some(false) => 1.0 - prob_affected,
        None => 1.0,
    }
}

/// A parent link, or None for an absent *or empty* id.
///
/// An empty id is no link at all, matching the reference engine's
/// `presentParent` and this crate's own validator: the empty-id person stays a
/// real variable with a prior, but nothing links to them.
fn present_parent(index: &HashMap<&str, usize>, id: Option<&str>) -> Option<usize> {
    id.filter(|id| !id.is_empty())
        .and_then(|id| index.get(id))
        .copied()
}

fn is_acyclic(persons: &[Person], index: &HashMap<&str, usize>) -> bool {
    let mut indegree = vec![0usize; persons.len()];
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); persons.len()];
    for (i, person) in persons.iter().enumerate() {
        for parent_id in [person.mother_id.as_deref(), person.father_id.as_deref()]
            .into_iter()
            .flatten()
        {
            if let Some(parent) = present_parent(index, Some(parent_id)) {
                indegree[i] += 1;
                children[parent].push(i);
            }
        }
    }
    let mut queue: Vec<usize> = (0..persons.len()).filter(|&i| indegree[i] == 0).collect();
    let mut visited = 0usize;
    let mut head = 0usize;
    while head < queue.len() {
        let node = queue[head];
        head += 1;
        visited += 1;
        for &child in &children[node] {
            indegree[child] -= 1;
            if indegree[child] == 0 {
                queue.push(child);
            }
        }
    }
    visited == persons.len()
}

/// Run exact peeling for one inheritance model.
pub fn peel(
    mode: InheritanceMode,
    persons: &[Person],
    config: &SolverConfig,
    options: &PeelOptions<'_>,
) -> PeelResult {
    if persons.is_empty() {
        return PeelResult {
            z: 1.0,
            log_z: 0.0,
            marginals_normalized: false,
            valid_assignments: 1,
            truncated: false,
            too_complex: false,
            truncation_reason: None,
            joint: HashMap::new(),
            marginals: HashMap::new(),
        };
    }

    let index: HashMap<&str, usize> = persons
        .iter()
        .enumerate()
        .map(|(i, p)| (p.id.as_str(), i))
        .collect();
    if index.len() != persons.len() {
        // Duplicate ids make the id-keyed marginals ambiguous: one person's
        // bucket would overwrite another's. Malformed input gets no answer,
        // exactly like a cyclic pedigree.
        return PeelResult::empty();
    }
    if !is_acyclic(persons, &index) {
        return PeelResult::empty();
    }

    let person_count = persons.len();
    let spaces: Vec<Vec<&'static str>> =
        persons.iter().map(|p| genotypes_for(mode, p.sex)).collect();
    let card: Vec<usize> = spaces.iter().map(|s| s.len()).collect();
    if card.contains(&0) {
        return PeelResult::empty();
    }

    // MZ pairs that name two real, distinct people. The pair list is a public
    // option, so a bad caller index is ignored rather than panicking below.
    let mz_pairs: Vec<(usize, usize)> = options
        .same_genotype_pairs
        .iter()
        .copied()
        .filter(|&(a, b)| a != b && a < person_count && b < person_count)
        .collect();

    // The equality factor fixes one member of each MZ pair, so that member's
    // base factor is skipped: a zygote contributes one prior, not two.
    //
    // Overlapping pairs are still one zygote, so the pairs are joined into
    // connected components and exactly one member per component keeps its base
    // factor. A per-pair choice could skip one member twice and leave two
    // priors for the same zygote.
    //
    // Which member is kept must not depend on person order. A zygote has one
    // sex: when a component has a known-sex member, that member is kept (the
    // unknown member's base factor carries the half prior for a sex the
    // co-twin already fixes). Otherwise the smallest index is kept, so the
    // shared half prior is counted once.
    let mut skipped_base: HashSet<usize> = HashSet::new();
    if !mz_pairs.is_empty() {
        fn find(parent: &mut [usize], mut x: usize) -> usize {
            while parent[x] != x {
                parent[x] = parent[parent[x]];
                x = parent[x];
            }
            x
        }
        let mut parent: Vec<usize> = (0..person_count).collect();
        for &(a, b) in &mz_pairs {
            let root_a = find(&mut parent, a);
            let root_b = find(&mut parent, b);
            if root_a != root_b {
                parent[root_a] = root_b;
            }
        }
        let mut keeper: HashMap<usize, usize> = HashMap::new();
        for i in 0..person_count {
            let root = find(&mut parent, i);
            let keep = keeper.entry(root).or_insert(i);
            if persons[*keep].sex == Sex::Unknown && persons[i].sex != Sex::Unknown {
                *keep = i;
            }
        }
        for &(a, b) in &mz_pairs {
            let keep = keeper[&find(&mut parent, a)];
            for member in [a, b] {
                if member != keep {
                    skipped_base.insert(member);
                }
            }
        }
    }

    // The linear factors, or the same graph with log tables for the fallback.
    let build_factors = |log: bool| -> Vec<Factor> {
        let mut factors: Vec<Factor> = Vec::new();
        for i in 0..person_count {
            let person = &persons[i];
            let mother = present_parent(&index, person.mother_id.as_deref()).unwrap_or(usize::MAX);
            let father = present_parent(&index, person.father_id.as_deref()).unwrap_or(usize::MAX);
            let has_parent = mother != usize::MAX || father != usize::MAX;
            let as_log = |weight: f64| {
                if weight > 0.0 {
                    weight.ln()
                } else {
                    f64::NEG_INFINITY
                }
            };

            if skipped_base.contains(&i) {
                // This person's base weight is supplied by the MZ equality factor.
            } else if !has_parent {
                let space = &spaces[i];
                let fill = |states: &[i32]| {
                    let weight = base_weight(
                        mode,
                        person.sex,
                        space[states[i] as usize],
                        None,
                        None,
                        false,
                        config,
                    );
                    if log {
                        as_log(weight)
                    } else {
                        weight
                    }
                };
                factors.push(if log {
                    build_log_factor(vec![i], &card, person_count, fill)
                } else {
                    build_factor(vec![i], &card, person_count, fill)
                });
            } else {
                let mut scope = vec![i];
                if mother != usize::MAX {
                    scope.push(mother);
                }
                if father != usize::MAX {
                    scope.push(father);
                }
                let space = &spaces[i];
                let mother_space = if mother != usize::MAX {
                    Some(&spaces[mother])
                } else {
                    None
                };
                let father_space = if father != usize::MAX {
                    Some(&spaces[father])
                } else {
                    None
                };
                let fill = |states: &[i32]| {
                    let mother_genotype = mother_space.map(|space| space[states[mother] as usize]);
                    let father_genotype = father_space.map(|space| space[states[father] as usize]);
                    let weight = base_weight(
                        mode,
                        person.sex,
                        space[states[i] as usize],
                        mother_genotype,
                        father_genotype,
                        true,
                        config,
                    );
                    if log {
                        as_log(weight)
                    } else {
                        weight
                    }
                };
                factors.push(if log {
                    build_log_factor(scope, &card, person_count, fill)
                } else {
                    build_factor(scope, &card, person_count, fill)
                });
            }

            // Ignoring a phenotype removes that *phenotype* and nothing else. A
            // declared marker is a second, independent observation on the same
            // genotype: an individual with a call and no phenotype still carries
            // the call, which is what the leave-one-out score in the inference
            // layer asks for and what the TypeScript engine does.
            let ignored_phenotype = options.ignore_phenotypes.contains(person.id.as_str());
            let space = &spaces[i];
            // Phenotype weight (or one, when the phenotype is ignored) times the
            // likelihood of every declared marker's call for this person.
            // Evidence is indexed by person id inside the helper, so a person
            // with no call for a marker contributes nothing for that marker
            // rather than dropping out of the factor.
            let evidence = options.evidence;
            let fill = |states: &[i32]| {
                let genotype = space[states[i] as usize];
                let phenotype = if ignored_phenotype {
                    1.0
                } else {
                    phenotype_weight(mode, person, genotype, config)
                };
                if !log {
                    if ignored_phenotype {
                        return evidence_likelihood(
                            mode, person.sex, genotype, evidence, &person.id,
                        );
                    }
                    if phenotype <= 0.0 {
                        return 0.0;
                    }
                    return phenotype
                        * evidence_likelihood(mode, person.sex, genotype, evidence, &person.id);
                }
                if phenotype <= 0.0 {
                    return f64::NEG_INFINITY;
                }
                phenotype.ln()
                    + log_evidence_likelihood(mode, person.sex, genotype, evidence, &person.id)
            };
            factors.push(if log {
                build_log_factor(vec![i], &card, person_count, fill)
            } else {
                build_factor(vec![i], &card, person_count, fill)
            });
        }
        // One equality factor per MZ pair: 1 when the genotype labels agree, 0
        // otherwise. Labels, not state indices, because an unknown-sex
        // person's space is larger than a known-sex co-twin's.
        for &(a, b) in &mz_pairs {
            let fill = |states: &[i32]| {
                let equal = spaces[a][states[a] as usize] == spaces[b][states[b] as usize];
                if log {
                    if equal {
                        0.0
                    } else {
                        f64::NEG_INFINITY
                    }
                } else if equal {
                    1.0
                } else {
                    0.0
                }
            };
            factors.push(if log {
                build_log_factor(vec![a, b], &card, person_count, fill)
            } else {
                build_factor(vec![a, b], &card, person_count, fill)
            });
        }
        factors
    };

    let limit = options.max_factor_entries;
    let factors = build_factors(false);
    let mut too_complex = false;
    let mut truncation_reason: Option<String> = None;
    let mut likelihood_issues = NumericIssues::default();

    let (likelihood, mut truncated) = eliminate(
        &factors,
        &HashSet::new(),
        &card,
        person_count,
        limit,
        &mut likelihood_issues,
    );
    let likelihood = match likelihood {
        Ok(factor) => factor,
        Err(error) => {
            // Nothing could be computed. Say so: a refused solve must never
            // read as a verdict about the model.
            too_complex = true;
            truncation_reason = Some(factor_too_large_reason(error.entries, error.limit));
            return PeelResult {
                z: 0.0,
                log_z: f64::NEG_INFINITY,
                marginals_normalized: false,
                valid_assignments: 0,
                truncated: true,
                too_complex,
                truncation_reason,
                joint: HashMap::new(),
                marginals: HashMap::new(),
            };
        }
    };
    let mut z = likelihood.table.first().copied().unwrap_or(0.0);
    let mut log_z = if z > 0.0 { z.ln() } else { f64::NEG_INFINITY };
    let mut marginals_normalized = false;
    let mut log_factors: Option<Vec<Factor>> = None;
    let count_source: Vec<Factor>;

    // When the linear answer underflowed or overflowed, redo the same graph in
    // log space. The floor catches subnormals too: a value that small has
    // already lost terms to underflow, so its likelihood and posteriors would
    // be inaccurate even though they are not exactly zero. A model whose
    // product overflowed to Infinity is just as unusable: its posteriors would
    // be Infinity/Infinity = NaN. In log space a possible model has a finite
    // log_z instead of reading as impossible; a truly impossible one is still
    // -Infinity.
    // An intermediate table can also lose entries while the final z stays
    // ordinary: a product that underflows to zero is flagged by the
    // elimination, and the log rerun recovers the dropped terms.
    const UNDERFLOW_FLOOR: f64 = 1e-300;
    if !likelihood_issues.degraded && z.is_finite() && z > UNDERFLOW_FLOOR {
        count_source = factors.iter().map(count_factor).collect();
    } else {
        let built = build_factors(true);
        let (log_likelihood, log_truncated) =
            eliminate_log(&built, &HashSet::new(), &card, person_count, limit);
        truncated |= log_truncated;
        match log_likelihood {
            Ok(factor) => {
                log_z = factor.table.first().copied().unwrap_or(f64::NEG_INFINITY);
                z = if log_z.is_finite() { log_z.exp() } else { 0.0 };
                marginals_normalized = log_z.is_finite();
            }
            Err(error) => {
                // The overflow could not be resolved in log space either. Keep
                // no usable likelihood: the too-complex flag carries the truth.
                too_complex = true;
                truncated = true;
                truncation_reason
                    .get_or_insert_with(|| factor_too_large_reason(error.entries, error.limit));
                log_z = f64::NEG_INFINITY;
                z = 0.0;
                marginals_normalized = false;
            }
        }
        count_source = built
            .iter()
            .map(to_support_factor)
            .map(|factor| count_factor(&factor))
            .collect();
        log_factors = Some(built);
    }

    // A caller that only reads the likelihood pays for neither the marginals
    // nor the exact count: the second elimination below is the whole cost of
    // `valid_assignments`, and the query eliminations are the whole cost of
    // the marginals and the joint.
    if options.likelihood_only {
        return PeelResult {
            z,
            log_z,
            marginals_normalized,
            valid_assignments: 0,
            truncated,
            too_complex,
            truncation_reason,
            joint: HashMap::new(),
            marginals: HashMap::new(),
        };
    }

    let mut count_issues = NumericIssues::default();
    let (counts, count_truncated) = eliminate(
        &count_source,
        &HashSet::new(),
        &card,
        person_count,
        limit,
        &mut count_issues,
    );
    truncated |= count_truncated;
    let valid_assignments = match counts {
        Ok(counts) => assignment_count(counts.table.first().copied().unwrap_or(0.0)),
        Err(error) => {
            too_complex = true;
            truncated = true;
            truncation_reason
                .get_or_insert_with(|| factor_too_large_reason(error.entries, error.limit));
            0
        }
    };

    // A forest gives every marginal in one upward/downward sweep. A cyclic
    // pedigree (consanguinity) needs one bucket elimination per query. The
    // underflow fallback skips the sweep: its messages would underflow too,
    // and one log elimination per accumulated person is exact.
    let forest =
        if !marginals_normalized && !factors.is_empty() && is_forest(&factors, person_count) {
            match message_beliefs(&factors, &card, person_count, limit) {
                Ok(Some(beliefs)) => Some(beliefs),
                // A non-finite message: fall back to one exact elimination
                // per query instead of reporting all-zero marginals.
                Ok(None) => None,
                Err(error) => {
                    too_complex = true;
                    truncated = true;
                    truncation_reason
                        .get_or_insert_with(|| factor_too_large_reason(error.entries, error.limit));
                    None
                }
            }
        } else {
            None
        };
    let mut component_z: HashMap<usize, f64> = HashMap::new();
    if let Some(forest) = &forest {
        for v in 0..person_count {
            let c = forest.component[v];
            if component_z.contains_key(&c) {
                continue;
            }
            component_z.insert(c, forest.beliefs[v].iter().sum());
        }
    }

    // One query elimination in log space, for a linear query that lost
    // entries. The log graph is rebuilt on demand and the result is read the
    // way the fallback reads it, normalised by log_z.
    let redo_in_log = |keep: &HashSet<usize>| -> Result<Option<Factor>, FactorTooLarge> {
        if !log_z.is_finite() {
            return Ok(None);
        }
        let built_owned;
        let built: &[Factor] = match &log_factors {
            Some(built) => built,
            None => {
                built_owned = build_factors(true);
                &built_owned
            }
        };
        let (result, _) = eliminate_log(built, keep, &card, person_count, limit);
        result.map(Some)
    };

    let mut marginals: HashMap<String, HashMap<String, f64>> = HashMap::new();
    for id in &options.accumulate {
        let Some(&person_index) = index.get(id.as_str()) else {
            continue;
        };
        let mut bucket = HashMap::new();
        let keep: HashSet<usize> = HashSet::from([person_index]);
        if let Some(forest) = &forest {
            // Message beliefs are component-local; scale by the partition
            // functions of the other components to get the whole-pedigree weight.
            let local = &forest.beliefs[person_index];
            let z_component = component_z
                .get(&forest.component[person_index])
                .copied()
                .unwrap_or(0.0);
            let scale = if z_component > 0.0 {
                z / z_component
            } else {
                0.0
            };
            for (s, genotype) in spaces[person_index].iter().enumerate() {
                bucket.insert(
                    (*genotype).to_string(),
                    local.get(s).copied().unwrap_or(0.0) * scale,
                );
            }
        } else if let Some(log_factors) = &log_factors {
            // Already normalised: exp(log marginal - log_z).
            let (query, query_truncated) =
                eliminate_log(log_factors, &keep, &card, person_count, limit);
            truncated |= query_truncated;
            let query = match query {
                Ok(query) => query,
                Err(error) => {
                    too_complex = true;
                    truncated = true;
                    truncation_reason
                        .get_or_insert_with(|| factor_too_large_reason(error.entries, error.limit));
                    continue;
                }
            };
            // A refused log likelihood is -Infinity; exp(value - log_z)
            // would be Infinity and later Infinity/Infinity = NaN.
            if !log_z.is_finite() {
                continue;
            }
            for (s, genotype) in spaces[person_index].iter().enumerate() {
                let value = query.table.get(s).copied().unwrap_or(f64::NEG_INFINITY);
                bucket.insert(
                    (*genotype).to_string(),
                    if value == f64::NEG_INFINITY {
                        0.0
                    } else {
                        (value - log_z).exp()
                    },
                );
            }
        } else {
            let mut issues = NumericIssues::default();
            let (query, query_truncated) =
                eliminate(&factors, &keep, &card, person_count, limit, &mut issues);
            truncated |= query_truncated;
            let mut from_log = false;
            let mut query = match query {
                Ok(query) => Some(query),
                Err(error) => {
                    too_complex = true;
                    truncated = true;
                    truncation_reason
                        .get_or_insert_with(|| factor_too_large_reason(error.entries, error.limit));
                    None
                }
            };
            if query.is_some() && issues.degraded {
                // The linear query lost entries to underflow or overflow; the
                // same query in log space is exact.
                match redo_in_log(&keep) {
                    Ok(Some(redone)) => {
                        query = Some(redone);
                        from_log = true;
                    }
                    Ok(None) => query = None,
                    Err(error) => {
                        too_complex = true;
                        truncated = true;
                        truncation_reason.get_or_insert_with(|| {
                            factor_too_large_reason(error.entries, error.limit)
                        });
                        query = None;
                    }
                }
            }
            let Some(query) = query else { continue };
            if from_log {
                if !log_z.is_finite() {
                    continue;
                }
                for (s, genotype) in spaces[person_index].iter().enumerate() {
                    let value = query.table.get(s).copied().unwrap_or(f64::NEG_INFINITY);
                    bucket.insert(
                        (*genotype).to_string(),
                        if value == f64::NEG_INFINITY {
                            0.0
                        } else {
                            (value - log_z).exp()
                        },
                    );
                }
            } else {
                for (s, genotype) in spaces[person_index].iter().enumerate() {
                    bucket.insert(
                        (*genotype).to_string(),
                        query.table.get(s).copied().unwrap_or(0.0),
                    );
                }
            }
        }
        marginals.insert(id.clone(), bucket);
    }

    let mut joint: HashMap<String, f64> = HashMap::new();
    if options.accumulate_joint.len() == 2 {
        let a = index.get(options.accumulate_joint[0].as_str()).copied();
        let b = index.get(options.accumulate_joint[1].as_str()).copied();
        if let (Some(a), Some(b)) = (a, b) {
            let keep: HashSet<usize> = HashSet::from([a, b]);
            let mut issues = NumericIssues::default();
            let (query, query_truncated) = if let Some(log_factors) = &log_factors {
                eliminate_log(log_factors, &keep, &card, person_count, limit)
            } else {
                eliminate(&factors, &keep, &card, person_count, limit, &mut issues)
            };
            truncated |= query_truncated;
            let mut from_log = log_factors.is_some();
            let mut query = match query {
                Ok(query) => Some(query),
                Err(error) => {
                    too_complex = true;
                    truncated = true;
                    truncation_reason
                        .get_or_insert_with(|| factor_too_large_reason(error.entries, error.limit));
                    None
                }
            };
            if query.is_some() && issues.degraded {
                // See the marginal loop: a lost linear query is redone in log
                // space.
                match redo_in_log(&keep) {
                    Ok(Some(redone)) => {
                        query = Some(redone);
                        from_log = true;
                    }
                    Ok(None) => query = None,
                    Err(error) => {
                        too_complex = true;
                        truncated = true;
                        truncation_reason.get_or_insert_with(|| {
                            factor_too_large_reason(error.entries, error.limit)
                        });
                        query = None;
                    }
                }
            }
            if let Some(query) = query {
                // A refused log likelihood leaves no usable joint: skip it.
                if !from_log || log_z.is_finite() {
                    let strides = strides_of(&query.scope, &card);
                    let mut states = vec![-1i32; person_count];
                    for (entry, &raw) in query.table.iter().enumerate() {
                        // Log tables are normalised by the same log_z the
                        // marginals use.
                        let weight = if from_log {
                            if raw == f64::NEG_INFINITY {
                                0.0
                            } else {
                                (raw - log_z).exp()
                            }
                        } else {
                            raw
                        };
                        if weight <= 0.0 {
                            continue;
                        }
                        let mut rest = entry;
                        for k in 0..query.scope.len() {
                            let value = rest / strides[k];
                            states[query.scope[k]] = value as i32;
                            rest -= value * strides[k];
                        }
                        let key = format!(
                            "{}|{}",
                            spaces[a][states[a] as usize], spaces[b][states[b] as usize]
                        );
                        *joint.entry(key).or_insert(0.0) += weight;
                    }
                }
            }
        }
    }

    PeelResult {
        z,
        log_z,
        marginals_normalized,
        valid_assignments,
        truncated,
        too_complex,
        truncation_reason,
        joint,
        marginals,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn founder(id: &str) -> Person {
        Person {
            id: id.to_string(),
            label: id.to_string(),
            sex: Sex::Male,
            affected: Some(false),
            obligate_carrier: false,
            deceased: false,
            mother_id: None,
            father_id: None,
            generation: None,
            twin_id: None,
            twin_zygosity: None,
        }
    }

    #[test]
    fn duplicate_person_ids_get_no_answer() {
        // Duplicate ids make the id-keyed marginals ambiguous, so the solve is
        // refused like a cyclic pedigree instead of reporting one person's
        // distribution for both.
        let persons = vec![founder("A"), founder("A")];
        let result = peel(
            InheritanceMode::AutosomalDominant,
            &persons,
            &SolverConfig::default(),
            &PeelOptions::empty(),
        );
        assert_eq!(result.z, 0.0);
        assert_eq!(result.log_z, f64::NEG_INFINITY);
        assert!(result.marginals.is_empty());
        assert!(result.joint.is_empty());
    }

    #[test]
    fn a_lost_intermediate_entry_is_flagged_for_the_log_rerun() {
        // One variable, two states. At state 0 the base and evidence factors
        // underflow when multiplied, before the transmission factor rescales
        // it; state 1 survives, so the final z (2e-200) is finite and above
        // the underflow floor and a final-z-only check would trust it. The
        // true sum is 3e-200.
        let card = vec![2usize];
        let factors = vec![
            Factor {
                scope: vec![0],
                table: vec![1e-200, 2e-200],
            },
            Factor {
                scope: vec![0],
                table: vec![1e-200, 1.0],
            },
            Factor {
                scope: vec![0],
                table: vec![1e200, 1.0],
            },
        ];
        let mut issues = NumericIssues::default();
        let (linear, _) = eliminate(
            &factors,
            &HashSet::new(),
            &card,
            1,
            MAX_FACTOR_ENTRIES,
            &mut issues,
        );
        let z = linear.unwrap().table[0];
        assert!(issues.degraded, "the underflowed entry must be flagged");
        assert!(
            z.is_finite() && z > 1e-300,
            "the final z alone looks ordinary: {z}"
        );
        assert!((z - 2e-200).abs() < 1e-213, "{z}");

        let log_factors: Vec<Factor> = factors
            .iter()
            .map(|factor| Factor {
                scope: factor.scope.clone(),
                table: factor.table.iter().map(|&value| value.ln()).collect(),
            })
            .collect();
        let (log_result, _) =
            eliminate_log(&log_factors, &HashSet::new(), &card, 1, MAX_FACTOR_ENTRIES);
        let log_z = log_result.unwrap().table[0];
        assert!(
            (log_z.exp() - 3e-200).abs() < 3e-213,
            "the log rerun recovers both states: {}",
            log_z.exp()
        );
    }

    #[test]
    fn a_parent_cycle_gets_no_answer() {
        // A two-person parent cycle is refused like duplicate ids: there is no
        // assignment to sum over.
        let mut a = founder("A");
        let mut b = founder("B");
        a.mother_id = Some("B".to_string());
        b.father_id = Some("A".to_string());
        let result = peel(
            InheritanceMode::AutosomalDominant,
            &[a, b],
            &SolverConfig::default(),
            &PeelOptions::empty(),
        );
        assert_eq!(result.z, 0.0);
        assert_eq!(result.log_z, f64::NEG_INFINITY);
    }

    #[test]
    fn assignment_count_rounds_and_saturates_but_is_only_exact_below_2_53() {
        assert_eq!(assignment_count(0.0), 0);
        assert_eq!(assignment_count(2.5), 3);
        assert_eq!(assignment_count(2_f64.powi(53)), 1 << 53);
        // The double cannot represent 2^53 + 1: both the count and the u64
        // carry the same rounded value, which is why the docs stop promising
        // exactness at 2^53.
        assert_eq!(assignment_count(2_f64.powi(53) + 1.0), 1 << 53);
        assert_eq!(assignment_count(f64::INFINITY), u64::MAX);
        assert_eq!(assignment_count(u64::MAX as f64), u64::MAX);
    }

    #[test]
    fn strides_of_saturates_at_usize_max_on_overflow() {
        // Three variables of cardinality usize::MAX: the stride two back is
        // already usize::MAX itself, and multiplying on must saturate there
        // rather than wrap to a small value (release) or panic on overflow
        // (debug). This overflows on every target width.
        let card = vec![usize::MAX; 3];
        let scope = [0usize, 1, 2];

        assert_eq!(size_of(&scope, &card), usize::MAX);
        assert_eq!(strides_of(&scope, &card), vec![usize::MAX, usize::MAX, 1]);
    }

    #[test]
    fn strides_of_saturates_at_the_overflow_point_across_a_wide_scope() {
        // Thirty variables of cardinality 5: 5^29 overflows even a 64-bit
        // usize, so the head strides saturate. Each stride is the saturating
        // product of the cardinalities behind it, and strides never decrease
        // towards the head (a wrapped product would).
        let card = vec![5usize; 30];
        let scope: Vec<usize> = (0..30).collect();
        let strides = strides_of(&scope, &card);

        let mut expected = vec![0usize; scope.len()];
        let mut running = 1usize;
        for k in (0..scope.len()).rev() {
            expected[k] = running;
            running = running.saturating_mul(card[scope[k]]);
        }
        assert_eq!(strides, expected);
        assert_eq!(strides[0], usize::MAX);
        assert_eq!(size_of(&scope, &card), usize::MAX);
        for pair in strides.windows(2) {
            assert!(pair[0] >= pair[1], "strides must not wrap: {strides:?}");
        }
    }

    #[test]
    fn strides_of_counts_down_from_the_last_variable() {
        // The ordinary case the elimination relies on: stride k is the
        // product of the cardinalities behind it.
        let card = [3usize, 4, 5];
        assert_eq!(strides_of(&[0, 1, 2], &card), vec![20, 5, 1]);
        assert_eq!(strides_of(&[2], &card), vec![1]);
        assert!(strides_of(&[], &card).is_empty());
    }

    #[test]
    fn likelihood_only_keeps_the_likelihood_and_drops_the_extras() {
        let persons = vec![founder("A"), founder("B")];
        let config = SolverConfig::default();

        let mut full_options = PeelOptions::empty();
        full_options.accumulate = vec!["A".to_string()];
        full_options.accumulate_joint = vec!["A".to_string(), "B".to_string()];
        let full = peel(
            InheritanceMode::AutosomalDominant,
            &persons,
            &config,
            &full_options,
        );

        let mut cheap_options = PeelOptions::empty();
        cheap_options.likelihood_only = true;
        let cheap = peel(
            InheritanceMode::AutosomalDominant,
            &persons,
            &config,
            &cheap_options,
        );

        assert_eq!(cheap.z, full.z);
        assert_eq!(cheap.log_z, full.log_z);
        assert!(cheap.marginals.is_empty());
        assert!(cheap.joint.is_empty());
        assert_eq!(cheap.valid_assignments, 0);
    }

    #[test]
    fn overlapping_mz_pairs_count_one_prior_per_zygote() {
        // Three members of one MZ zygote listed as overlapping pairs. With no
        // phenotype recorded, the answer must equal a single person's: each
        // extra member only adds an equality factor (which sums to one) and a
        // phenotype factor of one. A per-pair skip rule could skip one member
        // twice and keep two priors instead.
        let persons: Vec<Person> = ["A", "B", "C"]
            .into_iter()
            .map(|id| {
                let mut person = founder(id);
                person.sex = Sex::Unknown;
                person.affected = None;
                person
            })
            .collect();
        let config = SolverConfig {
            allele_freq_q: 0.5,
            ..SolverConfig::default()
        };
        let single = peel(
            InheritanceMode::XLinkedRecessive,
            &persons[..1],
            &config,
            &PeelOptions::empty(),
        );
        for pairs in [vec![(1, 0), (2, 1)], vec![(0, 1), (1, 2)]] {
            let mut options = PeelOptions::empty();
            options.same_genotype_pairs = pairs.clone();
            let result = peel(
                InheritanceMode::XLinkedRecessive,
                &persons,
                &config,
                &options,
            );
            assert!(
                (result.z - single.z).abs() < 1e-12,
                "{pairs:?}: {} vs one person's {}",
                result.z,
                single.z
            );
        }
    }

    #[test]
    fn overlapping_mz_pairs_keep_the_known_sex_prior() {
        // One unknown-sex member and two male ones: the zygote's sex is fixed
        // by the co-twins, so the answer must equal a single male person's and
        // must not depend on the pair order.
        let persons: Vec<Person> = ["U", "M1", "M2"]
            .into_iter()
            .enumerate()
            .map(|(i, id)| {
                let mut person = founder(id);
                person.sex = if i == 0 { Sex::Unknown } else { Sex::Male };
                person.affected = None;
                person
            })
            .collect();
        let config = SolverConfig {
            allele_freq_q: 0.5,
            ..SolverConfig::default()
        };
        let single = peel(
            InheritanceMode::XLinkedRecessive,
            &persons[1..2],
            &config,
            &PeelOptions::empty(),
        );
        for pairs in [vec![(0, 1), (1, 2)], vec![(1, 2), (0, 1)]] {
            let mut options = PeelOptions::empty();
            options.same_genotype_pairs = pairs.clone();
            let result = peel(
                InheritanceMode::XLinkedRecessive,
                &persons,
                &config,
                &options,
            );
            assert!(
                (result.z - single.z).abs() < 1e-12,
                "{pairs:?}: {} vs one male's {}",
                result.z,
                single.z
            );
        }
    }

    #[test]
    fn out_of_range_mz_pairs_are_ignored() {
        // same_genotype_pairs is a public option: an index that names no
        // person is ignored instead of panicking on persons[a].
        let persons = vec![founder("A"), founder("B")];
        let config = SolverConfig::default();
        let mut valid = PeelOptions::empty();
        valid.same_genotype_pairs = vec![(0, 1)];
        let expected = peel(
            InheritanceMode::AutosomalDominant,
            &persons,
            &config,
            &valid,
        );

        let mut bad = PeelOptions::empty();
        bad.same_genotype_pairs = vec![(0, 7), (7, 1), (1, 1), (0, 1)];
        let result = peel(InheritanceMode::AutosomalDominant, &persons, &config, &bad);
        assert_eq!(result.z, expected.z);
        assert_eq!(result.log_z, expected.log_z);
    }

    #[test]
    fn a_refused_joint_query_is_marked_truncated() {
        // A chain GF - M - S. The likelihood factors are at most 3 * 3 = 9
        // entries, under the 10-entry cap, but the message sweep and the joint
        // query for GF and S must merge both transmission factors around M
        // (3 * 3 * 3 = 27) and are refused. The partial answer must not read
        // as complete.
        let mut grandfather = founder("GF");
        grandfather.sex = Sex::Male;
        let mut mother = founder("M");
        mother.sex = Sex::Female;
        mother.father_id = Some("GF".to_string());
        let mut son = founder("S");
        son.sex = Sex::Male;
        son.mother_id = Some("M".to_string());
        let persons = vec![grandfather, mother, son];
        let mut options = PeelOptions::empty();
        options.max_factor_entries = 10;
        options.accumulate_joint = vec!["GF".to_string(), "S".to_string()];
        let result = peel(
            InheritanceMode::AutosomalDominant,
            &persons,
            &SolverConfig::default(),
            &options,
        );
        assert!(result.too_complex, "the 10-entry cap must refuse a query");
        assert!(result.truncated, "a refused query is a partial answer");
        assert!(result.joint.is_empty());
    }
}
