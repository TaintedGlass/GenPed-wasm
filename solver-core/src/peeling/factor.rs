//! Factor tables and the table operations the elimination runs on them.
//!
//! A factor is a sorted scope of person indices plus one `f64` per assignment
//! of that scope. Tables are indexed by strides over the scope; the size
//! arithmetic saturates, so an overflowing product can never wrap to a short
//! table that the state indexing would then read out of bounds.

/// A factor table that would have been allocated above the memory cap.
#[derive(Debug, Clone, Copy)]
pub(super) struct FactorTooLarge {
    pub(super) entries: usize,
    pub(super) limit: usize,
}

pub(super) struct Factor {
    pub(super) scope: Vec<usize>,
    pub(super) table: Vec<f64>,
}

/// Set when a linear table lost entries: a product underflowed to zero with
/// every input positive, or an entry overflowed to Infinity or NaN.
///
/// The final `z` can still look ordinary after such a loss, so the caller
/// reruns the graph in log space whenever this is set instead of trusting `z`
/// alone.
#[derive(Default)]
pub(super) struct NumericIssues {
    pub(super) degraded: bool,
}

pub(super) fn size_of(scope: &[usize], card: &[usize]) -> usize {
    // Saturate instead of wrapping: an overflowing product means the factor is
    // impossibly large, and a wrapped small value would allocate a short table
    // that the state indexing then reads out of bounds.
    scope
        .iter()
        .try_fold(1usize, |size, &v| size.checked_mul(card[v]))
        .unwrap_or(usize::MAX)
}

pub(super) fn strides_of(scope: &[usize], card: &[usize]) -> Vec<usize> {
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

pub(super) fn build_factor<F>(
    scope: Vec<usize>,
    card: &[usize],
    person_count: usize,
    fill: F,
) -> Factor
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

pub(super) fn multiply_many(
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

pub(super) fn sum_out(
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
pub(super) fn build_log_factor<F>(
    scope: Vec<usize>,
    card: &[usize],
    person_count: usize,
    fill: F,
) -> Factor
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

pub(super) fn multiply_many_log(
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

pub(super) fn sum_out_log(
    factor: &Factor,
    variable: usize,
    card: &[usize],
    person_count: usize,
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

pub(super) fn clone_factor(factor: &Factor) -> Factor {
    Factor {
        scope: factor.scope.clone(),
        table: factor.table.clone(),
    }
}

pub(super) fn count_factor(factor: &Factor) -> Factor {
    Factor {
        scope: factor.scope.clone(),
        table: factor
            .table
            .iter()
            .map(|&x| if x > 0.0 { 1.0 } else { 0.0 })
            .collect(),
    }
}

/// The support of a log factor as a linear 0/1 factor, for the exact count.
pub(super) fn to_support_factor(factor: &Factor) -> Factor {
    Factor {
        scope: factor.scope.clone(),
        table: factor
            .table
            .iter()
            .map(|&x| if x == f64::NEG_INFINITY { 0.0 } else { 1.0 })
            .collect(),
    }
}
