import { describe, expect, it } from 'vitest';
import { applySampleMap, parseGenomicFile } from './import';
import { callGenotype } from '../types/genomics';
import {
  emptySampleMap,
  mappedSampleCount,
  withSampleMapping,
  withoutSampleMapping,
} from './sampleMap';

describe('withSampleMapping: hostile sample names', () => {
  it('keeps "__proto__" as an own property instead of setting the prototype', () => {
    const next = withSampleMapping(emptySampleMap(), '__proto__', 'p1');
    expect(Object.hasOwn(next, '__proto__')).toBe(true);
    expect(next['__proto__']).toBe('p1');
    expect(Object.getPrototypeOf(next)).toBeNull();
    expect(mappedSampleCount(next)).toBe(1);
    // Nothing leaked onto Object.prototype.
    expect((Object.prototype as Record<string, unknown>)['p1']).toBeUndefined();
  });

  it('round-trips "constructor" and "toString" as own properties', () => {
    let map = emptySampleMap();
    map = withSampleMapping(map, 'constructor', 'p1');
    map = withSampleMapping(map, 'toString', 'p2');
    expect(map['constructor']).toBe('p1');
    expect(map['toString']).toBe('p2');
    expect(Object.keys(map).sort()).toEqual(['constructor', 'toString']);
    expect(mappedSampleCount(map)).toBe(2);
  });

  it('counts a mapped "__proto__" sample in the mapped-sample total', () => {
    let map = emptySampleMap();
    map = withSampleMapping(map, 'S1', 'p1');
    map = withSampleMapping(map, 'S2', 'p2');
    map = withSampleMapping(map, 'S3', 'p3');
    map = withSampleMapping(map, '__proto__', 'p4');
    expect(mappedSampleCount(map)).toBe(4);
    expect(Object.keys(map)).toHaveLength(4);
  });

  it('overwrites and removes entries without mutating the previous map', () => {
    const first = withSampleMapping(emptySampleMap(), '__proto__', 'p1');
    const second = withSampleMapping(first, '__proto__', 'p2');
    expect(first['__proto__']).toBe('p1');
    expect(second['__proto__']).toBe('p2');

    const cleared = withoutSampleMapping(second, '__proto__');
    expect(Object.hasOwn(cleared, '__proto__')).toBe(false);
    expect(Object.hasOwn(second, '__proto__')).toBe(true);
    expect(mappedSampleCount(cleared)).toBe(0);
  });

  it('upgrades a plain-object map (e.g. a saved one) to a null-prototype copy', () => {
    // A map rehydrated from storage is a plain object; copying it into a
    // null-prototype object is what makes the next "__proto__" assignment stick.
    const plain: Record<string, string> = Object.assign({}, { S1: 'p9' });
    const next = withSampleMapping(plain, '__proto__', 'p1');
    expect(next['S1']).toBe('p9');
    expect(Object.hasOwn(next, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(next)).toBeNull();
    // The input map is left alone.
    expect(Object.hasOwn(plain, '__proto__')).toBe(false);
  });
});

describe('applySampleMap with a wizard-built map', () => {
  it('imports a sample literally named "__proto__" (end to end)', () => {
    const parsed = parseGenomicFile('rsid,chromosome,position,__proto__,S2\nrs1,1,100,A/G,C/T');
    if (!parsed.ok) throw new Error('fixture failed');
    let map = emptySampleMap();
    map = withSampleMapping(map, '__proto__', 'person-proto');
    map = withSampleMapping(map, 'S2', 'person-2');
    const { applied } = applySampleMap(parsed.result, map);
    expect(applied.individuals.sort()).toEqual(['person-2', 'person-proto']);
    expect(applied.calls).toHaveLength(2);
    const proto = applied.calls.find((call) => call.individualId === 'person-proto');
    expect(proto && callGenotype(proto)).toBe('AG');
  });
});
