/**
 * A small, dependency-free draft-07 JSON Schema validator.
 *
 * The supported subset is exactly what the GenPed schemas use: type, required,
 * properties, additionalProperties, items, enum, const, minimum, maximum,
 * minLength, minItems and maxItems. That is enough to catch a renamed field, a
 * wrong type or an out-of-range value; it is not a general JSON Schema
 * implementation. `web/scripts/check-schema.mjs` applies the same rules in CI,
 * and `parsePedigreeFile` applies them on import, so a document that passes one
 * is not silently different from the other.
 */
import pedigreeSchema from '../../../schema/pedigree.json';

/** The keywords the GenPed schemas use. Unknown keywords are ignored. */
export interface JsonSchemaObject {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  minItems?: number;
  maxItems?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema | JsonSchema[];
}

export type JsonSchema = boolean | JsonSchemaObject;

/**
 * `schema/pedigree.json`: the schema-v1 pedigree FILE the app exports and
 * imports. Imported as data, so the runtime check and the checked-in schema
 * cannot drift apart.
 */
export const PEDIGREE_SCHEMA: JsonSchema = pedigreeSchema;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function validateInto(
  value: unknown,
  schema: JsonSchema,
  path: string,
  errors: string[],
): void {
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${path}: no value is allowed here`);
    return;
  }
  if (schema.type !== undefined) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!expected.some((type) => matchesType(value, type))) {
      errors.push(`${path}: expected ${expected.join(' or ')}, got ${typeOf(value)}`);
      // The remaining keywords are type-specific; one sentence is enough.
      return;
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${path}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (schema.enum !== undefined && !schema.enum.some((option) => deepEqual(value, option))) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: ${value} is below the minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: ${value} is above the maximum ${schema.maximum}`);
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength} character(s)`);
    }
  }
  if (Array.isArray(value)) {
    const entries = value as unknown[];
    if (schema.minItems !== undefined && entries.length < schema.minItems) {
      errors.push(`${path}: ${entries.length} item(s), at least ${schema.minItems} required`);
    }
    if (schema.maxItems !== undefined && entries.length > schema.maxItems) {
      errors.push(`${path}: ${entries.length} item(s), at most ${schema.maxItems} allowed`);
    }
    if (schema.items !== undefined) {
      entries.forEach((entry, index) => {
        const itemSchema = Array.isArray(schema.items)
          ? schema.items[index]
          : schema.items;
        if (itemSchema !== undefined) validateInto(entry, itemSchema, `${path}[${index}]`, errors);
      });
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(record, key)) errors.push(`${path}: missing required "${key}"`);
    }
    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(record)) {
      const childPath = `${path}.${key}`;
      const propertySchema = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (propertySchema !== undefined) {
        validateInto(entry, propertySchema, childPath, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${childPath}: not allowed by the schema`);
      } else if (schema.additionalProperties !== undefined) {
        validateInto(entry, schema.additionalProperties, childPath, errors);
      }
    }
  }
}

/**
 * One sentence per violation of `schema` by `value`; empty means valid.
 *
 * `path` names where the value came from (`$` for the document root) so a
 * message can point at the offending field.
 */
export function validateJsonSchema(
  value: unknown,
  schema: JsonSchema,
  path = '$',
): string[] {
  const errors: string[] = [];
  validateInto(value, schema, path, errors);
  return errors;
}
