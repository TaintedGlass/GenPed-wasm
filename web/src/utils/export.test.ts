import { at } from './at';
import { describe, expect, it, vi } from 'vitest';
import type { Person, SolverConfig } from '../types/genetics';
import {
  downloadText,
  exportPed,
  inlineComputedPaint,
  parsePedigreeFile,
  pedText,
  pedigreeExportBlockers,
  slug,
  toPedigreeFile,
} from './export';
import { MAX_STORED_PERSONS } from './families';

const config: SolverConfig = {
  penetrance: 0.9,
  phenocopy_rate: 0.01,
  de_novo_rate: 0.002,
  allele_freq_q: 0.004,
  founder_inbreeding: 0.25,
};

const persons: Person[] = [
  {
    id: 'a',
    label: 'I-1',
    sex: 'Male',
    affected: true,
    obligate_carrier: false,
    deceased: true,
    mother_id: null,
    father_id: null,
    generation: 0,
  },
  {
    id: 'b',
    label: 'II-1',
    sex: 'Female',
    affected: false,
    obligate_carrier: true,
    deceased: false,
    mother_id: null,
    father_id: 'a',
    generation: 1,
  },
];

describe('pedigree file round-trip', () => {
  it('survives export and import without data loss', () => {
    const file = toPedigreeFile(persons, config, ['b|a']);
    const parsed = parsePedigreeFile(JSON.stringify(file));
    expect(parsed.persons).toEqual(persons);
    expect(parsed.config).toEqual(config);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.couples).toEqual([['a', 'b']]);
  });

  it('reads an old file without founder inbreeding as off, and clamps a number', () => {
    const old = parsePedigreeFile(
      JSON.stringify({
        schema_version: 1,
        persons,
        config: { penetrance: 1, phenocopy_rate: 0, de_novo_rate: 0, allele_freq_q: 0.01 },
      }),
    );
    expect(old.config.founder_inbreeding).toBeNull();
    const clamped = parsePedigreeFile(
      JSON.stringify({ schema_version: 1, persons, config: { ...config, founder_inbreeding: 4 } }),
    );
    expect(clamped.config.founder_inbreeding).toBe(1);
  });

  it('drops dangling partner links on export', () => {
    const file = toPedigreeFile(persons, config, ['a|ghost', 'a|a', 'a|b|c']);
    expect(file.couples).toEqual([]);
  });

  it('derives a couple from a shared child, as the PED reader does', () => {
    // The same pedigree must yield the same `state.couples` (and so the same
    // imported-chart fingerprint) whether it arrived as JSON or PED.
    const child = { ...persons[1], id: 'c', label: 'c', mother_id: 'b', father_id: 'a' };
    const other = { ...persons[1], id: 'd', label: 'd', mother_id: null, father_id: null };
    const parsed = parsePedigreeFile(
      JSON.stringify({
        schema_version: 1,
        persons: [...persons, child, other],
        config,
        // The explicit link comes first; the shared-child pair follows.
        couples: [['a', 'd']],
      }),
    );
    expect(parsed.couples).toEqual([
      ['a', 'd'],
      ['a', 'b'],
    ]);
  });

  it('rejects an empty chart the way the PED reader refuses an empty table', () => {
    expect(() =>
      parsePedigreeFile(JSON.stringify({ schema_version: 1, persons: [], config })),
    ).toThrow('The file holds no people.');
  });

  it('refuses a malformed parent id instead of coercing it to no parent', () => {
    // `''` and `0` used to become null: a child silently lost a parent.
    for (const [field, value] of [
      ['mother_id', ''],
      ['father_id', 0],
      ['mother_id', 42],
    ] as const) {
      expect(() =>
        parsePedigreeFile(
          JSON.stringify({
            schema_version: 1,
            persons: [{ ...persons[1], [field]: value }],
            config,
          }),
        ),
      ).toThrow(new RegExp(`invalid ${field}`));
    }
    // An absent parent field is an old file and stays "no parent".
    const bare = { ...persons[1] } as Record<string, unknown>;
    delete bare.mother_id;
    delete bare.father_id;
    const parsed = parsePedigreeFile(
      JSON.stringify({ schema_version: 1, persons: [bare], config }),
    );
    expect(parsed.persons[0]).toMatchObject({ mother_id: null, father_id: null });
  });

  it('refuses a non-boolean carrier or deceased flag rather than reading truthiness', () => {
    // Boolean('false') is true, which inverts what the file says.
    for (const field of ['obligate_carrier', 'deceased']) {
      for (const value of ['false', 0, null]) {
        expect(() =>
          parsePedigreeFile(
            JSON.stringify({
              schema_version: 1,
              persons: [{ ...at(persons, 0), [field]: value }],
              config,
            }),
          ),
        ).toThrow(new RegExp(`invalid ${field}`));
      }
    }
  });

  it('refuses a non-array couples field instead of reading it as no couples', () => {
    expect(() =>
      parsePedigreeFile(JSON.stringify({ schema_version: 1, persons, config, couples: 'a|b' })),
    ).toThrow(/must be an array/);
  });

  it('reads a null couples field as no couples, as the schema defines it', () => {
    // schema/pedigree.json allows ["array", "null"], and PedigreeInput.couples
    // is CouplePair[] | null: null means "no couples", not a malformed file.
    const parsed = parsePedigreeFile(
      JSON.stringify({ schema_version: 1, persons, config, couples: null }),
    );
    expect(parsed.couples).toEqual([]);
  });

  it('rejects person ids that cannot form an unambiguous partner key', () => {
    const bar = { ...at(persons, 0), id: 'x|y' };
    expect(() =>
      parsePedigreeFile(JSON.stringify({ schema_version: 1, persons: [bar], config })),
    ).toThrow(/contains “\|”/);
    const spaced = { ...at(persons, 0), id: 'two words' };
    expect(() =>
      parsePedigreeFile(JSON.stringify({ schema_version: 1, persons: [spaced], config })),
    ).toThrow(/whitespace/);
  });

  it('round-trips twin links through JSON, and PED cannot carry them', () => {
    const twins: Person[] = [
      { ...at(persons, 0), id: 't1', mother_id: null, father_id: null, twin: { id: 't2', zygosity: 'MZ' } },
      { ...at(persons, 1), id: 't2', mother_id: null, father_id: null, twin: { id: 't1', zygosity: 'MZ' } },
    ];
    const parsed = parsePedigreeFile(JSON.stringify(toPedigreeFile(twins, config)));
    expect(parsed.persons.map((p) => [p.id, p.twin?.id, p.twin?.zygosity])).toEqual([
      ['t1', 't2', 'MZ'],
      ['t2', 't1', 'MZ'],
    ]);
    // The six PED columns have no twin field: the relationship is lost there.
    const rows = pedText(twins, 'FAM').trim().split('\n');
    expect(at(rows, 0).split('\t')).toHaveLength(6);
    expect(rows.join('\n')).not.toContain('MZ');
  });

  it('rejects parent cycles', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [
            { ...at(persons, 0), id: 'a', father_id: 'b' },
            { ...at(persons, 0), id: 'b', father_id: 'a' },
          ],
          config,
        }),
      ),
    ).toThrow(/cycle/);
  });

  it('accepts the deepest chain under the cap instead of overflowing the stack (FINAL-FIX-IMPORT 2)', () => {
    // A 5,000-person file is past the person cap now and refused on size
    // before the walk, so the stack-safety check uses the largest chain
    // that still parses: at the cap, youngest person first, so the cycle
    // check descends the whole chain.
    const count = MAX_STORED_PERSONS;
    const chain: Person[] = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return {
        ...at(persons, 0),
        id: `c${i}`,
        label: `c${i}`,
        sex: 'Unknown' as const,
        mother_id: null,
        father_id: i > 0 ? `c${i - 1}` : null,
        generation: null,
      };
    });
    const parsed = parsePedigreeFile(JSON.stringify({ schema_version: 1, persons: chain, config }));
    expect(parsed.persons).toHaveLength(count);
    expect(at(parsed.persons, 0).father_id).toBe(`c${count - 2}`);
    expect(at(parsed.persons, count - 1).father_id).toBeNull();
  });

  it('reports the deepest chain under the cap closed into a cycle instead of crashing (FINAL-FIX-IMPORT 2)', () => {
    const count = MAX_STORED_PERSONS;
    const chain: Person[] = Array.from({ length: count }, (_, depth) => {
      const i = count - 1 - depth;
      return {
        ...at(persons, 0),
        id: `c${i}`,
        label: `c${i}`,
        sex: 'Unknown' as const,
        mother_id: null,
        father_id: i > 0 ? `c${i - 1}` : `c${count - 1}`,
        generation: null,
      };
    });
    const file = JSON.stringify({ schema_version: 1, persons: chain, config });
    expect(() => parsePedigreeFile(file)).toThrow(/Parent links form a cycle: c\d+ → c\d+/);
    expect(() => parsePedigreeFile(file)).not.toThrow(/call stack|RangeError/);
  });

  it('rejects partner links to missing people', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons,
          config,
          couples: [['a', 'ghost']],
        }),
      ),
    ).toThrow(/missing person/);
  });

  it('rejects an unsupported schema version', () => {
    expect(() =>
      parsePedigreeFile(JSON.stringify({ schema_version: 2, persons: [], config })),
    ).toThrow(/schema_version/);
  });

  it('rejects duplicate ids', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [persons[0], { ...at(persons, 0) }],
          config,
        }),
      ),
    ).toThrow(/Duplicate id/);
  });

  it('rejects dangling parent references', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), father_id: 'ghost' }],
          config,
        }),
      ),
    ).toThrow(/missing parent/);
  });

  it('rejects a child with two same-sex parents', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [
            { ...at(persons, 0), id: 'a', sex: 'Male', mother_id: null, father_id: null },
            { ...at(persons, 0), id: 'b', sex: 'Male', mother_id: null, father_id: null },
            { ...at(persons, 0), id: 'c', sex: 'Male', mother_id: 'a', father_id: 'b' },
          ],
          config,
        }),
      ),
    ).toThrow(/cannot reproduce/);
  });

  it('rejects a same-sex partner link', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [
            { ...at(persons, 0), id: 'a', sex: 'Male' },
            { ...at(persons, 0), id: 'b', sex: 'Male' },
          ],
          config,
          couples: [['a', 'b']],
        }),
      ),
    ).toThrow(/cannot reproduce/);
  });

  it('accepts a child with one male and one female parent', () => {
    const parsed = parsePedigreeFile(
      JSON.stringify({
        schema_version: 1,
        persons: [
          { ...at(persons, 0), id: 'a', sex: 'Male', mother_id: null, father_id: null },
          { ...at(persons, 0), id: 'b', sex: 'Female', mother_id: null, father_id: null },
          { ...at(persons, 0), id: 'c', sex: 'Male', mother_id: 'b', father_id: 'a' },
        ],
        config,
      }),
    );
    expect(parsed.persons).toHaveLength(3);
  });

  it('rejects a non-boolean affected instead of erasing the phenotype', () => {
    for (const affected of ['false', 1, {}]) {
      expect(() =>
        parsePedigreeFile(
          JSON.stringify({
            schema_version: 1,
            persons: [{ ...at(persons, 0), affected }],
            config,
          }),
        ),
      ).toThrow(/affected/);
    }
    // null and absent stay "not recorded".
    const parsed = parsePedigreeFile(
      JSON.stringify({
        schema_version: 1,
        persons: [{ ...at(persons, 0), affected: null }],
        config,
      }),
    );
    expect(at(parsed.persons, 0).affected).toBeNull();
  });

  it('refuses to export a chart with no people', () => {
    // The importer refuses an empty pedigree, so the exporter must not write
    // a file the app itself cannot read back.
    expect(pedigreeExportBlockers([])).toEqual([expect.stringContaining('no people')]);
    expect(() => pedText([])).toThrow(/no people/);
    expect(() => toPedigreeFile([], config)).toThrow(/no people/);
  });

  it('rejects invalid sex values', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), sex: 'other' }],
          config,
        }),
      ),
    ).toThrow(/invalid sex/);
  });

  it('rejects the id "0", which PED reads as no person', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({ schema_version: 1, persons: [{ ...at(persons, 0), id: '0' }], config }),
      ),
    ).toThrow(/"0"/);
  });

  it('refuses an out-of-range or non-integer generation instead of passing it through', () => {
    // generation is an array index downstream: 1e9 freezes layout, and a
    // fraction reads differently in the solver and the chart.
    for (const generation of [1_000_000_000, -1, 1.5, '2']) {
      expect(() =>
        parsePedigreeFile(
          JSON.stringify({
            schema_version: 1,
            persons: [{ ...at(persons, 0), generation }],
            config,
          }),
        ),
      ).toThrow(/generation/);
    }
    // Past one row per person is already too far: no chart has that many rows.
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), generation: persons.length + 1 }],
          config,
        }),
      ),
    ).toThrow(/generation/);
    // Absent and null stay readable, and so does every in-range value.
    for (const generation of [null, 0, 1]) {
      const parsed = parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), generation }],
          config,
        }),
      );
      expect(at(parsed.persons, 0).generation).toBe(generation);
    }
  });

  it('refuses non-finite or out-of-range config numbers rather than silently clamping user data', () => {
    // JSON cannot carry Infinity literally, but 1e999 parses to it.
    const nonsense =
      '{"schema_version":1,"persons":[{"id":"a","label":"I-1","sex":"Male","affected":true,' +
      '"obligate_carrier":false,"deceased":false,"mother_id":null,"father_id":null}],' +
      '"config":{"penetrance":1e999,"phenocopy_rate":0,"de_novo_rate":0,"allele_freq_q":0.01}}';
    expect(() => parsePedigreeFile(nonsense)).toThrow(/penetrance/);

    for (const [field, value] of [
      ['penetrance', 2],
      ['phenocopy_rate', -0.5],
      ['de_novo_rate', 'fast'],
      ['allele_freq_q', null],
    ] as const) {
      expect(() =>
        parsePedigreeFile(
          JSON.stringify({
            schema_version: 1,
            persons,
            config: { ...config, [field]: value },
          }),
        ),
      ).toThrow(new RegExp(field));
    }
  });

  it('refuses a config that is present but not an object instead of reading defaults', () => {
    // A string or array used to read as every default, so a typo'd file
    // imported as a different pedigree with no complaint.
    for (const bad of ['fast', 3, [], true]) {
      expect(() =>
        parsePedigreeFile(JSON.stringify({ schema_version: 1, persons, config: bad })),
      ).toThrow(/"config" field must be an object/);
    }
    // Absent and null still mean the defaults an old file was written against.
    for (const none of [undefined, null]) {
      const parsed = parsePedigreeFile(
        JSON.stringify({ schema_version: 1, persons, config: none }),
      );
      expect(parsed.config.penetrance).toBe(1);
    }
  });

  it('refuses an over-cap file with the cap sentence before any cycle walk (FINAL-FIX-IMPORT 2)', () => {
    // One past the cap, and also a parent cycle: the count check runs right
    // after `persons` is built, so the refusal names the size, not the
    // loop — a hostile pick is refused without the cycle walk.
    const count = MAX_STORED_PERSONS + 1;
    const crowd: Person[] = Array.from({ length: count }, (_, i) => ({
      ...at(persons, 0),
      id: `p${i}`,
      label: `p${i}`,
      generation: null,
      father_id: i === 0 ? `p${count - 1}` : `p${i - 1}`,
    }));
    const file = JSON.stringify({ schema_version: 1, persons: crowd, config });
    expect(() => parsePedigreeFile(file)).toThrow(/holds 1,001 people/);
    expect(() => parsePedigreeFile(file)).toThrow(/more than the 1,000/);
    expect(() => parsePedigreeFile(file)).not.toThrow(/cycle/);
  });

  it('accepts a file exactly at the cap', () => {
    const count = MAX_STORED_PERSONS;
    const crowd: Person[] = Array.from({ length: count }, (_, i) => ({
      ...at(persons, 0),
      id: `p${i}`,
      label: `p${i}`,
      generation: null,
      father_id: null,
      mother_id: null,
    }));
    const parsed = parsePedigreeFile(JSON.stringify({ schema_version: 1, persons: crowd, config }));
    expect(parsed.persons).toHaveLength(count);
  });

  it('rejects a person field of the wrong type even when the reader would fall back', () => {
    // The reader falls back to the id for a non-string label; the schema is
    // the file contract and refuses the value instead of dropping it.
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), label: 42 }],
          config,
        }),
      ),
    ).toThrow(/schema\/pedigree\.json.*label/);
  });

  it('rejects a field the schema does not declare', () => {
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), nickname: 'grandpa' }],
          config,
        }),
      ),
    ).toThrow(/nickname.*not allowed by the schema/);
  });

  it('rejects a value outside a declared enum', () => {
    // The reader maps an unknown zygosity to DZ; the schema allows only MZ, DZ or null.
    expect(() =>
      parsePedigreeFile(
        JSON.stringify({
          schema_version: 1,
          persons: [{ ...at(persons, 0), twin_zygosity: 'XX' }],
          config,
        }),
      ),
    ).toThrow(/twin_zygosity.*not one of/);
  });

  it('still reads the legacy omissions the reader documents as defaults', () => {
    // Old files may omit the config and the fields with a documented fallback:
    // the schema check validates what the reader makes of them, not raw absence.
    const parsed = parsePedigreeFile(
      JSON.stringify({ schema_version: 1, persons: [{ id: 'a', sex: 'Male' }] }),
    );
    expect(at(parsed.persons, 0)).toMatchObject({
      id: 'a',
      label: 'a',
      affected: null,
      obligate_carrier: false,
      mother_id: null,
    });
    expect(parsed.config.penetrance).toBe(1);
  });

  it('refuses wire-only solver fields instead of silently discarding them', () => {
    // marker_evidence / target_*_id belong to the solver payload, not the
    // file format: accepting them here would drop declared evidence quietly.
    for (const field of ['marker_evidence', 'target_individual_id', 'target_partner_id', 'target_modes']) {
      expect(() =>
        parsePedigreeFile(
          JSON.stringify({
            schema_version: 1,
            persons,
            config,
            [field]: field === 'marker_evidence' ? [{ observed_dosages: { a: 1 } }] : null,
          }),
        ),
      ).toThrow(new RegExp(field));
    }
  });
});

describe('the PED table', () => {
  it('writes six columns and keeps "not recorded" distinct from unaffected', () => {
    const unknown: Person = {
      id: 'c',
      label: 'III-1',
      sex: 'Unknown',
      affected: null,
      obligate_carrier: false,
      deceased: false,
      mother_id: 'b',
      father_id: 'missing',
    };
    const rows = pedText([...persons, unknown], 'FAM').trim().split('\n');
    expect(rows).toEqual([
      // family, person, father, mother, sex (1 male / 2 female / 0 unknown),
      // phenotype (2 affected / 1 unaffected / 0 not recorded)
      'FAM\ta\t0\t0\t1\t2',
      'FAM\tb\ta\t0\t2\t1',
      // A dangling parent is written as no parent, not as an id nobody has.
      'FAM\tc\t0\tb\t0\t0',
    ]);
  });

  it('flattens tabs and newlines inside an id so they cannot become columns', () => {
    const odd: Person = {
      id: 'x\ty\nz',
      label: 'odd',
      sex: 'Male',
      affected: true,
      obligate_carrier: false,
      deceased: false,
      mother_id: null,
      father_id: null,
    };
    expect(pedText([odd], 'FAM')).toBe('FAM\tx_y_z\t0\t0\t1\t2\n');
  });

  it('replaces every whitespace character in a field, not just tabs and newlines', () => {
    // A space used to shift the row, so the id reimported as a missing parent.
    // The blocker below refuses such an id; this replacement is defence in
    // depth and never presented as the fix.
    const spaced: Person = { ...at(persons, 0), id: 'two words', father_id: null, mother_id: null };
    expect(pedText([spaced], 'FAM')).toBe('FAM\ttwo_words\t0\t0\t1\t2\n');
  });
});

describe('export refusals', () => {
  it('names every id that would not import again', () => {
    const blockers = pedigreeExportBlockers([
      { ...at(persons, 0), id: 'x|y' },
      { ...at(persons, 0), id: 'two words' },
      at(persons, 0),
      { ...at(persons, 0), id: '0' },
    ]);
    expect(blockers).toHaveLength(3);
    expect(blockers[0]).toMatch(/“x\|y” contains “\|”/);
    expect(blockers[1]).toMatch(/“two words” contains whitespace/);
    expect(blockers[2]).toMatch(/“0”/);
  });

  it('refuses to write a JSON file whose ids its own importer rejects', () => {
    expect(() => toPedigreeFile([{ ...at(persons, 0), id: '0' }], config)).toThrow(/“0”/);
    expect(() => toPedigreeFile([{ ...at(persons, 0), id: 'a|b' }], config)).toThrow(/contains “\|”/);
  });

  it('refuses to export parent links its own importer rejects', () => {
    // A stored chart keeps dangling parent ids (normalizePersons keeps any
    // string), and the JSON writer used to write them verbatim: the export
    // reimported as "references missing parent". The PED writer degrades a
    // dangling parent to 0, so the shared gate must refuse before either.
    const dangling = { ...at(persons, 0), father_id: 'ghost' };
    expect(at(pedigreeExportBlockers([dangling]), 0)).toMatch(/missing parent "ghost"/);
    expect(() => toPedigreeFile([dangling], config)).toThrow(/missing parent "ghost"/);

    const selfParent = { ...at(persons, 0), mother_id: at(persons, 0).id };
    expect(at(pedigreeExportBlockers([selfParent]), 0)).toMatch(/own parent/);
    expect(() => toPedigreeFile([selfParent], config)).toThrow(/own parent/);

    const bothParents = [
      { ...at(persons, 0), id: 'a', mother_id: 'b', father_id: 'b' },
      { ...at(persons, 0), id: 'b' },
    ];
    expect(at(pedigreeExportBlockers(bothParents), 0)).toMatch(/both parents/);

    const sameSex = [
      { ...at(persons, 0), id: 'a', sex: 'Male' as const },
      { ...at(persons, 0), id: 'b', sex: 'Male' as const },
      { ...at(persons, 0), id: 'c', sex: 'Male' as const, mother_id: 'a', father_id: 'b' },
    ];
    expect(at(pedigreeExportBlockers(sameSex), 0)).toMatch(/cannot reproduce/);

    const cycle = [
      { ...at(persons, 0), id: 'a', father_id: 'b' },
      { ...at(persons, 0), id: 'b', father_id: 'a' },
    ];
    expect(at(pedigreeExportBlockers(cycle), 0)).toMatch(/cycle/);
    expect(() => toPedigreeFile(cycle, config)).toThrow(/cycle/);
  });
});

describe('downloading', () => {
  function stubDownload() {
    const anchor = {
      href: '',
      download: '',
      clicked: false,
      removed: false,
      click() {
        this.clicked = true;
      },
      remove() {
        this.removed = true;
      },
    };
    vi.stubGlobal('document', {
      createElement: () => anchor,
      body: { appendChild: () => {} },
    });
    const created: Blob[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      created.push(blob as Blob);
      return 'blob:test';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revoked.push(String(url));
    });
    return { anchor, created, revoked };
  }

  it('slugs a name that survives a file system', () => {
    expect(slug('My Chart!')).toBe('my-chart');
    expect(slug('  spaced  out ')).toBe('spaced-out');
    expect(slug('!!!')).toBe('pedigree');
  });

  it('clicks a temporary anchor and revokes the URL afterwards', () => {
    vi.useFakeTimers();
    try {
      const { anchor, created, revoked } = stubDownload();
      downloadText('chart.txt', 'hello', 'text/plain');
      expect(anchor.clicked).toBe(true);
      expect(anchor.removed).toBe(true);
      expect(anchor.download).toBe('chart.txt');
      expect(anchor.href).toBe('blob:test');
      expect(created[0]).toBeInstanceOf(Blob);
      expect(at(created, 0).type).toBe('text/plain');
      expect(revoked).toEqual([]);
      // The URL must outlive the click: it is revoked on a later turn.
      vi.advanceTimersByTime(2000);
      expect(revoked).toEqual(['blob:test']);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('writes a PED download with the family id in the name', () => {
    vi.useFakeTimers();
    try {
      const { anchor } = stubDownload();
      exportPed(persons, 'FAM');
      expect(anchor.download).toBe('fam-pedigree.ped');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

describe('export paint', () => {
  it('copies computed paint onto the clone, by index', () => {
    const make = () => {
      const props: Record<string, string> = {};
      return {
        props,
        style: {
          setProperty: (key: string, value: string) => {
            props[key] = value;
          },
        },
      };
    };
    const source = [make(), make()];
    const clone = [make(), make()];
    const computed: Record<number, Record<string, string>> = {
      0: {},
      1: { fill: 'rgb(255, 0, 0)', stroke: 'rgb(0, 0, 255)', display: 'inline' },
    };
    inlineComputedPaint(
      source as unknown as Element[],
      clone as unknown as Element[],
      (element, property) =>
        computed[source.indexOf(element as unknown as (typeof source)[number])]?.[property] ?? '',
    );
    expect(at(clone, 0).props).toEqual({});
    expect(at(clone, 1).props).toEqual({
      fill: 'rgb(255, 0, 0)',
      stroke: 'rgb(0, 0, 255)',
      display: 'inline',
    });
  });
});
