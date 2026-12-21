// Timing harness for the solver.
//
// Builds synthetic pedigrees of a named shape and reports how long one full
// `analyzePedigree` takes in the TypeScript reference engine and (when the
// release binary exists) in the native Rust solver. The TypeScript and native
// numbers in docs/benchmarks.md come from here, so they can be re-run rather
// than believed.
//
// The shape builders are exported: bench-browser.mjs draws the same pedigrees
// to time the Wasm path in a real browser, so both tables describe the same
// inputs.
//
// Usage (from web/):
//   bun scripts/bench.mjs [--runs 3] [--bin ../../solver-core/target/release/genped]
//
// Shapes:
//   tree N   N people, no consanguinity -> the tree peeling path
//   loop N   N people, a first-cousin mating closes a loop -> variable elimination
//
// Each pedigree has exactly one affected person, so the analysis also runs the
// conflict attribution: the time is the whole report, not one peeling pass.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePedigree } from '../src/engine/genetics.ts';
import { DEFAULT_CONFIG } from '../src/types/genetics.ts';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// --- synthetic pedigrees ------------------------------------------------------

function person(id, sex, extra = {}) {
  return {
    id,
    label: id,
    sex,
    affected: false,
    obligate_carrier: false,
    deceased: false,
    mother_id: null,
    father_id: null,
    ...extra,
  };
}

let serial = 0;
const nextId = (prefix) => `${prefix}${serial++}`;

export function tree(limit) {
  serial = 0;
  const persons = [person(nextId('f'), 'male'), person(nextId('m'), 'female')];
  let couples = [[persons[0].id, persons[1].id]];
  while (persons.length + 4 <= limit && couples.length) {
    const next = [];
    for (const [father, mother] of couples) {
      if (persons.length + 4 > limit) break;
      const son = person(nextId('c'), 'male', { father_id: father, mother_id: mother });
      const wife = person(nextId('s'), 'female');
      const daughter = person(nextId('c'), 'female', { father_id: father, mother_id: mother });
      const husband = person(nextId('s'), 'male');
      persons.push(son, wife, daughter, husband);
      next.push([son.id, wife.id], [husband.id, daughter.id]);
    }
    couples = next;
  }
  persons[2].affected = true; // first child of the founder couple
  return persons;
}

export function loop(limit) {
  serial = 0;
  // founders -> brother and sister -> their children marry (first cousins)
  const f0 = person(nextId('f'), 'male');
  const m0 = person(nextId('m'), 'female');
  const a = person(nextId('c'), 'male', { father_id: f0.id, mother_id: m0.id });
  const b = person(nextId('c'), 'female', { father_id: f0.id, mother_id: m0.id });
  const wa = person(nextId('s'), 'female');
  const wb = person(nextId('s'), 'male');
  const c = person(nextId('c'), 'male', { father_id: a.id, mother_id: wa.id });
  const d = person(nextId('c'), 'female', { father_id: wb.id, mother_id: b.id });
  const e = person(nextId('c'), 'male', { father_id: c.id, mother_id: d.id });
  e.affected = true;
  const persons = [f0, m0, a, b, wa, wb, c, d, e];
  // descend from the consanguineous child: adds two people per generation
  let parent = e;
  while (persons.length + 2 <= limit) {
    const spouse = person(nextId('s'), parent.sex === 'male' ? 'female' : 'male');
    const kid = person(nextId('c'), 'male', {
      father_id: parent.sex === 'male' ? parent.id : spouse.id,
      mother_id: parent.sex === 'male' ? spouse.id : parent.id,
    });
    persons.push(spouse, kid);
    parent = kid;
  }
  return persons;
}

/** True when some person's two parents share an ancestor. */
export function closesLoop(persons) {
  const byId = new Map(persons.map((x) => [x.id, x]));
  const ancestorsOf = (id) => {
    const seen = new Set();
    const stack = [id];
    while (stack.length) {
      const cur = byId.get(stack.pop());
      if (!cur) continue;
      for (const up of [cur.mother_id, cur.father_id]) {
        if (up && !seen.has(up)) {
          seen.add(up);
          stack.push(up);
        }
      }
    }
    return seen;
  };
  return persons.some(
    (x) => x.mother_id && x.father_id && [...ancestorsOf(x.mother_id)].some((id) => ancestorsOf(x.father_id).has(id)),
  );
}

function input(persons) {
  return {
    schema_version: 1,
    persons,
    config: { ...DEFAULT_CONFIG },
    target_modes: null,
    target_individual_id: null,
    target_partner_id: null,
    couples: null,
    marker_evidence: null,
  };
}

// --- timing --------------------------------------------------------------------

const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];

function timeTs(persons, budget, runs) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    analyzePedigree(input(persons), budget === undefined ? {} : { conflictBudget: budget });
    times.push(performance.now() - t0);
  }
  return median(times);
}

// The wire format spells sex as `Male`, the TypeScript model as `male`.
function wire(persons) {
  const sex = { male: 'Male', female: 'Female', unknown: 'Unknown' };
  return JSON.stringify({
    ...input(persons),
    persons: persons.map((x) => ({ ...x, sex: sex[x.sex] ?? 'Unknown' })),
  });
}

function timeCli(persons, bin, runs) {
  const payload = wire(persons);
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    execFileSync(bin, ['eval', '-'], { input: payload, stdio: ['pipe', 'pipe', 'pipe'] });
    times.push(performance.now() - t0);
  }
  return median(times);
}

/** The benchmark proper: only runs when this file is executed, not imported. */
function main() {
  const args = process.argv.slice(2);
  const argOf = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const bin = resolve(webDir, argOf('--bin', '../solver-core/target/release/genped'));
  const runs = Number(argOf('--runs', '3'));

  // warm the JIT with the smallest shape so the first row is not measuring module load
  timeTs(tree(12), undefined, runs);
  timeTs(tree(12), 0, runs);

  const shapes = [
    ['tree', 12],
    ['tree', 24],
    ['tree', 48],
    ['tree', 96],
    ['loop', 12],
    ['loop', 20],
    ['loop', 32],
  ];

  console.log(`${process.version} / bun ${Bun.version}, median of ${runs} runs, bin ${existsSync(bin) ? bin : '(missing: TS only)'}`);
  console.log('');
  console.log('`solve` = conflict attribution switched off (`conflictBudget: 0`), i.e. the six-mode inference only.');
  console.log('`full`  = the whole report, conflict attribution included.');
  console.log('');
  console.log('| shape | people | loop | TS solve (ms) | TS full (ms) | Rust native full (ms) |');
  console.log('|---|---:|:---:|---:|---:|---:|');
  for (const [name, limit] of shapes) {
    const persons = name === 'tree' ? tree(limit) : loop(limit);
    const solve = timeTs(persons, 0, runs);
    const full = timeTs(persons, undefined, runs);
    const cli = existsSync(bin) ? timeCli(persons, bin, runs) : null;
    console.log(
      `| ${name} | ${persons.length} | ${closesLoop(persons) ? 'yes' : 'no'} | ${solve.toFixed(1)} | ${full.toFixed(1)} | ${cli === null ? 'n/a' : cli.toFixed(1)} |`,
    );
  }
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
