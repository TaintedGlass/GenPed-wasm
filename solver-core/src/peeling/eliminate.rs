//! Variable elimination over the factor graph.
//!
//! The same greedy min-size order serves tree pedigrees and consanguinity
//! loops: the variable whose merge would allocate the smallest table is summed
//! out next, until only the kept variables remain. `eliminate` runs on linear
//! tables, and `eliminate_log` repeats the work in log space when a linear
//! table lost entries to underflow or overflow.

use std::collections::HashSet;

use super::factor::{
    clone_factor, multiply_many, multiply_many_log, size_of, sum_out, sum_out_log, Factor,
    FactorTooLarge, NumericIssues,
};

pub(super) fn eliminate_log(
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

pub(super) fn eliminate(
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
