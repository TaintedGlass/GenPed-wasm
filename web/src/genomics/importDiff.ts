/**
 * What changed between two imports.
 *
 * Re-importing a table replaces the dataset silently: the same file with one
 * column reordered, or a re-export that lost half its calls, looks exactly like
 * a fresh import. This compares the calls that are already in the browser with
 * the ones about to replace them, so the summary can say what moved.
 *
 * The comparison is by call identity: a person and a marker. A call whose
 * genotype or status changed is not gained or lost, it changed.
 */
import { isObservedCall, type GenotypeCall } from '../types/genomics';
import { plural } from '../utils/plural';

/** The parts of a call that a diff cares about, kept small on purpose. */
export interface CallSignature {
  markerId: string;
  individualId: string;
  /** `genotype|status`, so any change to either reads as a change. */
  value: string;
}

export interface ImportDiff {
  markersBefore: number;
  markersAfter: number;
  callsBefore: number;
  callsAfter: number;
  /** Markers in the incoming file that the loaded dataset did not have. */
  markersGained: number;
  markersLost: number;
  callsGained: number;
  callsLost: number;
  /** Same person and marker, different genotype or status. */
  callsChanged: number;
  /** True when the previous set was read through a cap, so the counts are a floor. */
  truncated: boolean;
}

export function signatureOf(call: GenotypeCall): CallSignature {
  return {
    markerId: call.markerId,
    individualId: call.individualId,
    value: `${isObservedCall(call) ? call.genotype : ''}|${call.status}`,
  };
}

const key = (call: CallSignature) => `${call.markerId}\u0000${call.individualId}`;

export function diffImports(
  before: CallSignature[],
  after: CallSignature[],
  markerIds: { before: string[]; after: string[] },
  options: { truncated?: boolean } = {},
): ImportDiff {
  const previous = new Map(before.map((call) => [key(call), call.value]));
  const incoming = new Map(after.map((call) => [key(call), call.value]));

  let callsGained = 0;
  let callsChanged = 0;
  for (const [id, value] of incoming) {
    const was = previous.get(id);
    if (was === undefined) callsGained += 1;
    else if (was !== value) callsChanged += 1;
  }
  let callsLost = 0;
  for (const id of previous.keys()) if (!incoming.has(id)) callsLost += 1;

  const beforeMarkers = new Set(markerIds.before);
  const afterMarkers = new Set(markerIds.after);
  let markersGained = 0;
  for (const id of afterMarkers) if (!beforeMarkers.has(id)) markersGained += 1;
  let markersLost = 0;
  for (const id of beforeMarkers) if (!afterMarkers.has(id)) markersLost += 1;

  return {
    markersBefore: beforeMarkers.size,
    markersAfter: afterMarkers.size,
    callsBefore: previous.size,
    callsAfter: incoming.size,
    markersGained,
    markersLost,
    callsGained,
    callsLost,
    callsChanged,
    truncated: Boolean(options.truncated),
  };
}

/** One sentence per thing that moved, in the order a reader cares about them. */
export function describeDiff(diff: ImportDiff): string[] {
  const lines: string[] = [];
  if (diff.callsBefore > 0) {
    lines.push(
      `Compared with the dataset already loaded: ${plural(diff.callsGained, 'call')} added, ${diff.callsLost} removed, ${diff.callsChanged} changed.`,
    );
    lines.push(
      `Markers: ${diff.markersGained} added, ${diff.markersLost} removed, ${diff.markersAfter} in the file.`,
    );
    if (diff.callsLost > 0) {
      lines.push(
        'Calls that are no longer present stop being evidence: a declared marker with no usable calls contributes nothing and says so, rather than reusing the calls it had before.',
      );
    }
  } else {
    lines.push(
      `First dataset in this browser: ${plural(diff.callsAfter, 'call')}, ${plural(diff.markersAfter, 'marker')}.`,
    );
  }
  if (diff.truncated) {
    lines.push(
      'The previous dataset was read through a cap, so the "added" count is an upper bound and the "removed" and "changed" counts are a lower bound.',
    );
  }
  return lines;
}
