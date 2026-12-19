// Checks values against the pinned Immich OpenAPI document. It covers the
// JSON Schema keywords that document uses: $ref, type (single or a list that
// includes "null"), properties, required, additionalProperties, items, enum,
// allOf, anyOf, oneOf, minimum, maximum, minItems, minLength, pattern and the
// uuid and date-time formats. Unknown keywords are ignored.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export function loadSpec(version = '4.0.0') {
  const file = join(here, '..', 'fixtures', 'immich', `openapi-v${version}.json`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(want, value) {
  const got = typeOf(value);
  return got === want || (want === 'number' && got === 'integer');
}

export function createValidator(spec) {
  const schemas = spec.components.schemas;

  function resolve(schema) {
    while (schema && schema.$ref) {
      const name = schema.$ref.split('/').pop();
      if (!schemas[name]) throw new Error(`Unknown schema ${schema.$ref}`);
      schema = schemas[name];
    }
    return schema;
  }

  function check(schema, value, path, errors) {
    // A $ref may sit beside other keywords, as in {"$ref": ..., "default": ...}.
    if (schema.$ref) return check(resolve(schema), value, path, errors);

    if (schema.allOf) for (const part of schema.allOf) check(part, value, path, errors);
    if (schema.anyOf || schema.oneOf) {
      const options = schema.anyOf || schema.oneOf;
      const passing = options.filter(option => check(option, value, path, []).length === 0);
      if (passing.length === 0) errors.push(`${path}: matches none of ${options.length} options`);
      if (schema.oneOf && passing.length > 1) errors.push(`${path}: matches more than one option`);
    }

    if (schema.type) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(t => typeMatches(t, value))) {
        errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
        return errors;
      }
    }
    if (value === null) return errors;

    if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
    }
    if (typeof value === 'string') {
      if (schema.format === 'uuid' && !UUID.test(value)) errors.push(`${path}: not a uuid`);
      if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${path}: not a date-time`);
      if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${path}: does not match the pattern`);
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`);
      if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: above ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: fewer than ${schema.minItems} items`);
      if (schema.items) value.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, errors));
    }
    if (typeOf(value) === 'object') {
      for (const key of schema.required || []) {
        if (!(key in value)) errors.push(`${path}: missing required ${key}`);
      }
      const props = schema.properties || {};
      for (const [key, item] of Object.entries(value)) {
        if (props[key]) check(props[key], item, `${path}.${key}`, errors);
        else if (schema.additionalProperties === false) errors.push(`${path}: unexpected property ${key}`);
        else if (typeof schema.additionalProperties === 'object') check(schema.additionalProperties, item, `${path}.${key}`, errors);
      }
    }
    return errors;
  }

  return {
    schema: name => schemas[name],
    validate(schemaOrName, value) {
      const schema = typeof schemaOrName === 'string' ? { $ref: `#/components/schemas/${schemaOrName}` } : schemaOrName;
      return check(schema, value, '$', []);
    },
    // The JSON schema of a route's response, or null when the response has no
    // JSON body.
    responseSchema(path, method, status = '200') {
      const op = spec.paths[path]?.[method.toLowerCase()];
      if (!op) throw new Error(`${method} ${path} is not in the document`);
      const response = op.responses[String(status)];
      if (!response) throw new Error(`${method} ${path} has no ${status} response`);
      return response.content?.['application/json']?.schema ?? null;
    },
    requestSchema(path, method) {
      const op = spec.paths[path]?.[method.toLowerCase()];
      return op?.requestBody?.content?.['application/json']?.schema ?? null;
    },
    permission(path, method) {
      return spec.paths[path]?.[method.toLowerCase()]?.['x-immich-permission'] ?? null;
    },
  };
}
