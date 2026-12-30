// Minimal JSON Schema subset validator. Pure, no imports, never throws.

export type JsonType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

export interface JsonSchema {
  type?: JsonType | readonly JsonType[];
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: false;
  enum?: readonly unknown[];
  const?: unknown;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const MAX_ERRORS = 50;
const MAX_DEPTH = 64;

function typeOf(value: unknown): JsonType | 'undefined' | 'other' {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'number':
      if (!Number.isFinite(value)) return 'other';
      return Number.isInteger(value) ? 'integer' : 'number';
    case 'object':
      return 'object';
    case 'undefined':
      return 'undefined';
    default:
      return 'other';
  }
}

function matchesType(actual: ReturnType<typeof typeOf>, expected: JsonType): boolean {
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

function show(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s;
  } catch {
    return String(value);
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return show(a) === show(b);
}

function propPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? path + '.' + key : path + '[' + JSON.stringify(key) + ']';
}

function check(schema: JsonSchema, value: unknown, path: string, errors: string[], depth: number): void {
  if (errors.length >= MAX_ERRORS) return;
  if (depth > MAX_DEPTH) {
    errors.push(path + ': nesting too deep');
    return;
  }
  const actual = typeOf(value);

  if (schema.type !== undefined) {
    const types: readonly JsonType[] = typeof schema.type === 'string' ? [schema.type] : schema.type;
    let ok = false;
    for (let i = 0; i < types.length; i++) if (matchesType(actual, types[i])) ok = true;
    if (!ok) {
      errors.push(path + ': must be ' + (types.length === 1 ? types[0] : 'one of ' + types.join(', ')));
      return;
    }
  }

  if (schema.const !== undefined && !sameValue(value, schema.const)) {
    errors.push(path + ': must equal ' + show(schema.const));
  }
  if (schema.enum !== undefined) {
    let ok = false;
    for (let i = 0; i < schema.enum.length; i++) if (sameValue(value, schema.enum[i])) ok = true;
    if (!ok) errors.push(path + ': must be one of ' + schema.enum.map(show).join(', '));
  }

  if (actual === 'string') {
    const s = value as string;
    if (schema.minLength !== undefined && s.length < schema.minLength) {
      errors.push(path + ': must have length >= ' + schema.minLength);
    }
    if (schema.maxLength !== undefined && s.length > schema.maxLength) {
      errors.push(path + ': must have length <= ' + schema.maxLength);
    }
  }

  if (actual === 'number' || actual === 'integer') {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) errors.push(path + ': must be >= ' + schema.minimum);
    if (schema.maximum !== undefined && n > schema.maximum) errors.push(path + ': must be <= ' + schema.maximum);
  }

  if (actual === 'array') {
    const arr = value as unknown[];
    if (schema.minItems !== undefined && arr.length < schema.minItems) {
      errors.push(path + ': must have at least ' + schema.minItems + ' items');
    }
    if (schema.maxItems !== undefined && arr.length > schema.maxItems) {
      errors.push(path + ': must have at most ' + schema.maxItems + ' items');
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < arr.length; i++) check(schema.items, arr[i], path + '[' + i + ']', errors, depth + 1);
    }
  }

  if (actual === 'object') {
    const obj = value as Record<string, unknown>;
    const props = schema.properties;
    if (schema.required !== undefined) {
      for (let i = 0; i < schema.required.length; i++) {
        const key = schema.required[i];
        if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
          errors.push(propPath(path, key) + ': is required');
        }
      }
    }
    if (props !== undefined) {
      const keys = Object.keys(props);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
          check(props[key], obj[key], propPath(path, key), errors, depth + 1);
        }
      }
    }
    if (schema.additionalProperties === false) {
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        if (props === undefined || !Object.prototype.hasOwnProperty.call(props, keys[i])) {
          errors.push(propPath(path, keys[i]) + ': is not allowed');
        }
      }
    }
  }
}

/** Validates `value` against `schema`. Errors look like `$.diagnosis[0].confidence: must be <= 1`. */
export function validate(schema: JsonSchema, value: unknown, path = '$'): ValidationResult {
  const errors: string[] = [];
  try {
    check(schema, value, path, errors, 0);
  } catch {
    errors.push(path + ': could not be validated');
  }
  return { valid: errors.length === 0, errors };
}
