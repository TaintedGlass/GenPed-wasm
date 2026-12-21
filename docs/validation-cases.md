# Validation cases

Hand-solved cases used by the automated regression suite in
`web/src/engine/genetics.test.ts` and `web/src/utils/export.test.ts`. Run them with:

```bash
cd web
bun run test
```

All posteriors are computed with the stated configuration. "Compatible" means at least one complete
genotype assignment explains every phenotype under full penetrance.

## 1. Autosomal recessive: unaffected sibling of an affected child

**Pedigree.** Unaffected father (I-1), unaffected mother (I-2), affected son (II-1), unaffected
daughter (II-2). `q = 1e-6`, target II-2.

**Hand solution.** The parents must both be `Aa`. Among unaffected children, the prior genotype
space is `AA` and `Aa` in a 1:2 ratio, so

```
P(II-2 is Aa | unaffected) = 2/3
P(II-2 is AA | unaffected) = 1/3
```

**Assertions.**

- `carrierRisk === 2/3` (within 0.001).
- `P(Aa) === 2/3`.
- All compatible-mode posteriors sum to 1.
- AD is ruled out; AR is compatible.

## 2. X-linked recessive: affected daughter of an unaffected father

**Pedigree.** Unaffected father, unaffected mother, affected daughter.

**Hand solution.** A daughter inherits one X from her father. An affected daughter must be `XᵃXᵃ`,
so her father must be `XᵃY` and therefore affected. The observed unaffected father is a strict
contradiction under full penetrance, so XLR is ruled out and the father appears among the conflicting
individuals.

X-linked dominant is also ruled out: the affected daughter would need an affected father (or a
de novo allele), and full penetrance is assumed.

**Assertions.**

- XLR `RuledOut`, conflicts contain the father.
- XLD `RuledOut`.

## 3. X-linked dominant: affected father with an unaffected daughter

**Pedigree.** Affected father, unaffected mother, unaffected daughter.

**Hand solution.** An affected father is `XᵃY` and passes `Xᵃ` to every daughter, so every daughter
must be affected. An unaffected daughter is therefore incompatible with XLD under full penetrance.
XLR remains compatible for this small pedigree.

**Assertions.**

- XLD `RuledOut`.
- XLR `Compatible`.

## 4. Y-linked: father to every son

**Pedigree.** Affected father, unaffected mother, affected son, unaffected daughter.

**Hand solution.** A Y-linked allele travels from father to son only. The affected son is compatible;
the daughter cannot carry the trait. Mitochondrial inheritance is ruled out because the affected
father cannot transmit mitochondria, and X-linked dominant is ruled out because an affected father
would affect every daughter.

**Assertions.**

- Y-linked `Compatible`.
- XLD `RuledOut`.
- MT `RuledOut`.

## 5. Mitochondrial: maternal transmission only

**Pedigree A (fit).** Affected mother, unaffected father, affected son, affected daughter.

**Hand solution.** Mitochondria come from the mother, so all children of an affected mother can be
affected. The pattern is compatible with mitochondrial inheritance.

**Pedigree B (fail).** Unaffected mother, affected father, affected son.

**Hand solution.** The father cannot transmit mitochondria; an affected son of an unaffected mother
is a strict contradiction.

**Assertions.**

- Pedigree A: MT `Compatible`.
- Pedigree B: MT `RuledOut`.

## 6. Autosomal dominant: affected child of two unaffected parents

**Pedigree.** Unaffected father, unaffected mother, affected son.

**Hand solution.** Under full penetrance, an affected child needs at least one affected parent. Both
parents are unaffected, so AD is ruled out. AR remains compatible with both parents as carriers. If
the de novo rate is raised to `0.01`, a new dominant allele on the paternal or maternal copy makes
the model conditional rather than impossible.

**Assertions.**

- Strict config: AD `RuledOut`; conflicts contain both parents and the child.
- `de_novo_rate = 0.01`: AD `PossibleWithIncompletePenetranceOrDeNovo`, `strictFeasible === false`,
  and the explanation mentions de novo mutation.
- `penetrance = 0.5`: AD becomes conditional (an unaffected carrier parent can transmit without
  showing the phenotype).

## 7. Carrier risk and offspring risk integrate correctly

**Pedigree.** Unaffected parents, affected son, target father. `q = 1e-6`.

**Hand solution.** Both parents are obligate `Aa` under AR. A future child of the two carrier parents
has a 1/4 chance of being `aa`, hence a 25% affected risk for a son and for a daughter.

**Assertions.**

- `couple.childRisk.son === 0.25`.
- `couple.childRisk.daughter === 0.25`.

## 8. Import/export round-trip

**Fixture.** Two people with deceased and obligate-carrier flags, one parent link, and a non-default
solver config.

**Assertions.**

- Export then import preserves persons, config, and `schema_version`.
- `schema_version: 2` is rejected.
- Duplicate ids are rejected.
- A missing parent id is rejected.
- Invalid sex values are rejected.

## 9. Empty and malformed input

- An empty pedigree returns all six mode reports and a warning, without throwing.
- A single person returns six reports.
- Dangling parent references warn "not in the pedigree" and do not crash the solver.
- Parent-link cycles are reported as a graph warning.

## Manual acceptance checks

- Load every preset; the status count chips and matrix match the expected pattern in the README.
- Toggle penetrance to 100% on the "Dominant with incomplete penetrance" preset; AD flips from
  conditional to ruled out.
- Add a partner and a child to the AR preset; child labels increment within the selected generation.
- Add an unlinked person, use *Link people* to click that person and an existing person, and confirm
  a union line appears and both nodes share a row when they are unrelated.
- Link two people across generations and confirm the line remains visible without moving either row.
- Try to set a descendant as a parent; the editor refuses the cycle instead of rendering it.
- Undo and redo person and partner-link changes; the chart returns to the same individuals and unions.
- Export JSON after adding an explicit childless couple, import it, and confirm the partner line returns.
- Export SVG, PNG, JSON, and PED; open each file and confirm it contains the expected chart or table.
- Import the exported JSON; confirm the chart and settings are restored.
- Navigate the chart with Tab/Enter/arrow keys only; confirm focus remains visible.
- Check 1440 px, 1024 px, and 390 px widths; no horizontal scrolling or clipped controls.
- **Family library:** create a new family from a preset, edit it, switch to another family — the
  “Save your changes?” dialog appears with Save/Discard/Cancel. Choose Save and confirm
  both families persist in the rail after reload.
- **Autosave:** edit a family, close the tab, reopen the URL — the family is restored with all
  edits intact.
- **Zoom:** click the magnifier button below the chart, click a node — the chart zooms in on that
  point. Zoom controls show level, in/out/reset. Reset returns to 100% and exits zoom mode.
- **Zoom keyboard:** Esc exits zoom mode; zoom mode button toggles correctly.
