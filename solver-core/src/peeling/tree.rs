//! Elston–Stewart tree message passing.
//!
//! When the factor graph is a forest, one upward and one downward sweep over
//! each tree produce every marginal at once, instead of one bucket
//! elimination per query. A cyclic graph falls back to the per-query
//! elimination in `eliminate`.

use std::collections::{HashMap, VecDeque};

use super::factor::{clone_factor, multiply_many, sum_out, Factor, FactorTooLarge, NumericIssues};

pub(super) fn is_forest(factors: &[Factor], person_count: usize) -> bool {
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

pub(super) struct Beliefs {
    pub(super) beliefs: Vec<Vec<f64>>,
    pub(super) component: Vec<usize>,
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
pub(super) fn message_beliefs(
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
        let mut queue = VecDeque::new();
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
