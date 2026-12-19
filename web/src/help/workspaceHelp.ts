/**
 * What each workbench does, what it will not do, and how to get going.
 *
 * Kept as data so the copy can be checked: a help panel that drifts into
 * claiming a diagnosis is worse than no help panel, and the test next to this
 * file refuses the words that would do it.
 */

export interface WorkspaceHelp {
  /** Used in the button's label: "How to use Genomics". */
  label: string;
  purpose: string;
  /** What this screen cannot tell you. Always non-empty. */
  limits: string[];
  tips: string[];
}

export const WORKSPACE_HELP: Record<'genomics' | 'inheritance' | 'pedigree', WorkspaceHelp> = {
  pedigree: {
    label: 'Pedigree',
    purpose:
      'Draw a family and read what each of the six Mendelian models makes of it. Click a person to edit them, link two people, or add a relative; every change is undoable and every open chart keeps its own history.',
    limits: [
      'A compatible model does not prove a diagnosis: it means at least one genotype assignment explains the phenotypes you recorded, under the assumptions on the sliders.',
      'A parent you have not drawn, or a phenotype you have not recorded, is unknown, never guessed. An unknown sex may be either, so the sex-linked models weigh both readings.',
      'Offspring risk assumes the couple you selected and the model in focus. It is not a reproductive decision aid.',
    ],
    tips: [
      'Click a person to edit them; drag a node to move it, and Auto layout puts everyone back.',
      'Quick add reads a whole family as text, one person per line, with parents after a colon.',
      'Ctrl+K opens every action, including a jump to any person; ? lists the shortcuts.',
      'This browser saves the open chart as you edit (the dot marks unsaved changes); Save to charts keeps a copy in the library.',
    ],
  },
  genomics: {
    label: 'Genomics',
    purpose:
      'Browse the marker records you imported: filter by chromosome, region, gene, genotype or call status, sort the table, and open one marker to see every sample that has a call for it.',
    limits: [
      'This screen shows what your file said. Nothing is uploaded, looked up or annotated, so a call the file does not explain stays unexplained.',
      'No call for a marker is not the absence of a variant: it usually means that sample was not tested for it. There is no reference panel here to compare against.',
      'The quality column is shown as reported. A Q score only changes an answer if you ask for per-call weighting on the Inheritance screen.',
    ],
    tips: [
      'Filter first, then export: "Export view (CSV)" writes exactly the rows matching the filters you set, in the sort order on screen.',
      'Narrowing by call status is how you find the blanks — Missing and No call are different claims, and both are named.',
      'The sample and pair checks below cover the whole dataset, not your current filter.',
    ],
  },
  inheritance: {
    label: 'Inheritance',
    purpose:
      'Compare the calls you declared with the genotypes each of the six inheritance models implies, and read a log10 Bayes factor for every model relative to the best-supported one. The observed column is a genotype call from your file; the inferred column is a posterior from the peeling solver, and the two answer different questions and are never silently combined.',
    limits: [
      'A shared genotype does not prove an inheritance path, pathogenicity or a diagnosis. This screen weighs models against each other, not against the truth.',
      'Only copies of the allele you declare are counted. The app never decides which allele is pathogenic — that is your call, and it is the whole input.',
      '"Best supported" means best of these six models, on these calls, with these settings. It is not a statement about the family.',
      'Several declared markers are normally read as independent observations of one allele count, so their likelihoods multiply; that reading is not a haplotype. A group declaration saved earlier is still read as one merged phase-based burden summary, which is a summary and not a linkage or recombination model; phase orientation across markers is not a stored fact.',
      'A Bayes factor compares the same data under each model. It is not a probability that a model is true, and it says nothing about whether any variant causes the phenotype.',
      'The inferred column is Elston–Stewart peeling over the family tree, with variable elimination where consanguinity closes a loop, using the current penetrance, phenocopy and de novo rates. It assumes one locus and founders in Hardy–Weinberg equilibrium, optionally with a founder inbreeding coefficient F (off by default).',
    ],
    tips: [
      'Only a marker you declare is read as evidence; every other call stays a record beside the model. Until then this screen runs on phenotypes alone: open one or more markers in the table below and declare them through the evidence wizard, whose validation step says how many calls can be read and which people have none. If all six models stay within about 0.02 decades, your data do not separate them.',
      'The shaded row is the model on screen; the filled mark is the model the observations support best, and models with the same likelihood share it. Click any model row to list the calls behind it, with the dosage and the rate each one contributed.',
      'A quality floor drops doubtful calls and names them. Turn on per-call weighting to use each call\'s stored quality as its own error rate; calls with no quality fall back to the batch rate.',
    ],
  },
};

/** Lines that would turn a help panel into a claim. Refused by the test. */
export const OVERCLAIM_PATTERNS: RegExp[] = [/\bproves?\b/i, /\bconfirms?\b/i, /\bdiagnos(?:is|ed|e)\b/i, /\btherefore you\b/i];

export function helpLines(help: WorkspaceHelp): string[] {
  return [help.purpose, ...help.limits, ...help.tips];
}
