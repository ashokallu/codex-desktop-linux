import schema from "./schema/v1/schema.json" with { type: "json" };

import { verifySchemaPin } from "./verify-schema-pin.mjs";

verifySchemaPin();

const MAX_VALIDATION_DEPTH = 128;

function fail(path, message) {
  const error = new Error(`${path} ${message}`);
  error.name = "AcpSchemaValidationError";
  error.code = "MALFORMED_MESSAGE";
  error.validationPath = path;
  throw error;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isRecord(value);
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function resolveReference(reference, path) {
  if (typeof reference !== "string" || !reference.startsWith("#/$defs/")) {
    fail(path, `uses unsupported schema reference ${String(reference)}`);
  }
  const name = reference.slice("#/$defs/".length).replaceAll("~1", "/").replaceAll("~0", "~");
  const definition = schema.$defs?.[name];
  if (!definition) fail(path, `references unknown schema definition ${name}`);
  return definition;
}

function validateFormat(value, format, path) {
  if (format === "double") {
    if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "must be a finite double");
    return;
  }
  const bounds = {
    int32: [-2_147_483_648, 2_147_483_647],
    int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    uint16: [0, 65_535],
    uint32: [0, 4_294_967_295],
    uint64: [0, Number.MAX_SAFE_INTEGER],
  }[format];
  if (!bounds) fail(path, `uses unsupported schema format ${format}`);
  if (!Number.isSafeInteger(value) || value < bounds[0] || value > bounds[1]) {
    fail(path, `must be a safe ${format} integer`);
  }
}

function validates(candidateSchema, value, path, depth) {
  try {
    validate(candidateSchema, value, path, depth);
    return true;
  } catch (error) {
    if (error?.code === "MALFORMED_MESSAGE") return false;
    throw error;
  }
}

function validate(candidateSchema, value, path, depth = 0) {
  if (!isRecord(candidateSchema)) fail(path, "uses an invalid schema node");
  if (depth > MAX_VALIDATION_DEPTH) fail(path, "exceeded the schema validation depth bound");

  if (candidateSchema.$ref !== undefined) {
    validate(resolveReference(candidateSchema.$ref, path), value, path, depth + 1);
  }
  for (const branch of candidateSchema.allOf ?? []) validate(branch, value, path, depth + 1);
  if (candidateSchema.anyOf && !candidateSchema.anyOf.some((branch) => validates(branch, value, path, depth + 1))) {
    fail(path, "does not match any allowed schema variant");
  }
  if (candidateSchema.oneOf) {
    const matches = candidateSchema.oneOf.filter((branch) => validates(branch, value, path, depth + 1)).length;
    if (matches !== 1) fail(path, `must match exactly one schema variant; matched ${matches}`);
  }

  if (candidateSchema.type !== undefined) {
    const types = Array.isArray(candidateSchema.type) ? candidateSchema.type : [candidateSchema.type];
    if (!types.some((type) => matchesType(value, type))) fail(path, `must have type ${types.join(" or ")}`);
  }
  if (Object.hasOwn(candidateSchema, "const") && !Object.is(value, candidateSchema.const)) {
    fail(path, `must equal ${JSON.stringify(candidateSchema.const)}`);
  }
  if (candidateSchema.enum && !candidateSchema.enum.some((entry) => Object.is(entry, value))) {
    fail(path, "must be one of the schema enum values");
  }
  if (typeof value === "number") {
    if (candidateSchema.minimum !== undefined && value < candidateSchema.minimum) {
      fail(path, `must be at least ${candidateSchema.minimum}`);
    }
    if (candidateSchema.maximum !== undefined && value > candidateSchema.maximum) {
      fail(path, `must be at most ${candidateSchema.maximum}`);
    }
  }
  if (candidateSchema.format !== undefined && value !== null) {
    validateFormat(value, candidateSchema.format, path);
  }

  if (Array.isArray(value)) {
    if (candidateSchema.minItems !== undefined && value.length < candidateSchema.minItems) {
      fail(path, `must contain at least ${candidateSchema.minItems} items`);
    }
    if (candidateSchema.maxItems !== undefined && value.length > candidateSchema.maxItems) {
      fail(path, `must contain at most ${candidateSchema.maxItems} items`);
    }
    if (candidateSchema.items) {
      value.forEach((entry, index) => validate(candidateSchema.items, entry, `${path}[${index}]`, depth + 1));
    }
  }

  if (isRecord(value)) {
    for (const key of candidateSchema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail(path, `must contain required property ${key}`);
    }
    for (const [key, propertySchema] of Object.entries(candidateSchema.properties ?? {})) {
      if (Object.hasOwn(value, key)) validate(propertySchema, value[key], `${path}.${key}`, depth + 1);
    }
  }
}

export function validateSchemaDefinition(name, value, label = name) {
  const definition = schema.$defs?.[name];
  if (!definition) fail(label, `uses unknown schema definition ${String(name)}`);
  validate(definition, value, label);
  return value;
}
