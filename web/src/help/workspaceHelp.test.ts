import { describe, expect, it } from 'vitest';
import { helpLines, OVERCLAIM_PATTERNS, WORKSPACE_HELP } from './workspaceHelp';

const entries = Object.entries(WORKSPACE_HELP);

describe('workbench help copy', () => {
  it('covers every workbench', () => {
    expect(Object.keys(WORKSPACE_HELP).sort()).toEqual(['genomics', 'inheritance', 'pedigree']);
  });

  it('says what each one does, what it will not do, and how to start', () => {
    for (const [kind, help] of entries) {
      expect(help.purpose.length, `${kind} purpose`).toBeGreaterThan(60);
      expect(help.limits.length, `${kind} limits`).toBeGreaterThanOrEqual(3);
      expect(help.tips.length, `${kind} tips`).toBeGreaterThanOrEqual(2);
      // A reader who only reads the limits must still learn the load-bearing one.
      expect(help.limits.join(' '), `${kind} shared caveat`).toMatch(/does not prove|not the absence/i);
    }
  });

  it('never drifts into a claim', () => {
    // "does not prove an inheritance path, pathogenicity or a diagnosis" is the
    // point of the panel; a bare claim is not. So: inside a sentence, an
    // overclaim word is only allowed when a negator comes before it.
    const negators = /\b(?:not|never|no|nor|without|cannot)\b/gi;
    for (const [kind, help] of entries) {
      for (const line of helpLines(help)) {
        for (const sentence of line.split(/(?<=[.;])\s+/)) {
          for (const pattern of OVERCLAIM_PATTERNS) {
            const hit = pattern.exec(sentence);
            if (!hit) continue;
            const negation = [...sentence.matchAll(negators)].pop();
            const guarded = negation !== undefined && negation.index < hit.index;
            expect(guarded, `${kind}: "${sentence}" — ${hit[0]} is not guarded by a negation`).toBe(true);
          }
        }
      }
    }
  });

  it('names the load-bearing limits a user has to know', () => {
    const genomics = WORKSPACE_HELP.genomics.limits.join(' ');
    expect(genomics).toMatch(/not the absence of a variant/i);
    expect(genomics).toMatch(/Nothing is uploaded/i);

    const inheritance = WORKSPACE_HELP.inheritance.limits.join(' ');
    expect(inheritance).toMatch(/does not prove/i);
    expect(inheritance).toMatch(/never decides which allele is pathogenic/i);
    expect(inheritance).toMatch(/best of these six models/i);
    // The linkage-disequilibrium caveat lives in the panel, not only in a comment.
    expect(inheritance).toMatch(/not a haplotype/i);
  });
});
