/**
 * Validation for the caller's JSON Schema and for the result the model returns against it (#1751).
 *
 * The repo has no ajv (see `lib/json-schema-validate.ts`), and that validator checks one level of an
 * input object. A `web.extract` result is an arbitrary caller-shaped document, so this walks the
 * keywords a result schema needs — `type`, `enum`, `const`, `properties`, `required`,
 * `additionalProperties`, `items`, string/number/array bounds — and REFUSES a schema that uses
 * anything else that changes what is valid (`$ref`, `oneOf`, …). An unsupported keyword is an error,
 * never a silent pass: a result must not be reported "schema-valid" by a validator that skipped the
 * part of the schema that would have rejected it.
 */
import { matchesType } from "../json-schema-validate.js";

type Schema = Record<string, unknown>;

/** Keywords that annotate and never decide validity. */
const ANNOTATIONS = new Set(["$schema", "$id", "title", "description", "default", "examples", "$comment"]);
const SUPPORTED = new Set([
	"type", "enum", "const", "properties", "required", "additionalProperties", "items",
	"minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "pattern",
]);
const MAX_DEPTH = 8;
const MAX_NODES = 400;

const isObj = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/** Why this schema cannot be used, or null when it can. */
export function schemaProblem(schema: unknown): string | null {
	if (!isObj(schema)) return "schema must be a JSON Schema object";
	if (schema.type !== "object") return 'schema.type must be "object"';
	return walk(schema, "schema", 0, { nodes: 0 });
}

function walk(node: unknown, path: string, depth: number, budget: { nodes: number }): string | null {
	if (!isObj(node)) return `${path} must be an object`;
	if (depth > MAX_DEPTH) return `${path} is nested too deeply`;
	if (++budget.nodes > MAX_NODES) return "schema is too large";
	for (const key of Object.keys(node)) {
		if (ANNOTATIONS.has(key)) continue;
		if (!SUPPORTED.has(key)) return `${path}.${key} is not supported (supported: ${[...SUPPORTED].join(", ")})`;
	}
	const type = node.type;
	if (type !== undefined && !(typeof type === "string" || (Array.isArray(type) && type.every((t) => typeof t === "string")))) return `${path}.type must be a string or list of strings`;
	if (node.required !== undefined && !(Array.isArray(node.required) && node.required.every((r) => typeof r === "string"))) return `${path}.required must be a list of strings`;
	if (node.enum !== undefined && !Array.isArray(node.enum)) return `${path}.enum must be a list`;
	if (typeof node.pattern === "string") {
		try { new RegExp(node.pattern); } catch { return `${path}.pattern is not a valid expression`; }
	} else if (node.pattern !== undefined) return `${path}.pattern must be a string`;
	if (node.properties !== undefined) {
		if (!isObj(node.properties)) return `${path}.properties must be an object`;
		for (const [name, child] of Object.entries(node.properties)) {
			const problem = walk(child, `${path}.properties.${name}`, depth + 1, budget);
			if (problem) return problem;
		}
	}
	if (isObj(node.additionalProperties)) {
		const problem = walk(node.additionalProperties, `${path}.additionalProperties`, depth + 1, budget);
		if (problem) return problem;
	} else if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") return `${path}.additionalProperties must be a boolean or a schema`;
	if (node.items !== undefined) {
		const problem = walk(node.items, `${path}.items`, depth + 1, budget);
		if (problem) return problem;
	}
	return null;
}

/** The first way `value` breaks `schema`, or null when it satisfies it. `schema` must pass {@link schemaProblem}. */
export function resultProblem(schema: Schema, value: unknown, path = "result"): string | null {
	const type = schema.type as string | string[] | undefined;
	if (type !== undefined) {
		const types = Array.isArray(type) ? type : [type];
		// `matchesType("object")` accepts null (typeof null), so null is decided here, not there.
		const ok = value === null ? types.includes("null") : matchesType(value, type);
		if (!ok) return `${path} must be ${types.join(" or ")}`;
	}
	if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return `${path} must be one of the allowed values`;
	if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) return `${path} must equal the required constant`;
	if (typeof value === "string") {
		if (typeof schema.minLength === "number" && [...value].length < schema.minLength) return `${path} is shorter than ${schema.minLength}`;
		if (typeof schema.maxLength === "number" && [...value].length > schema.maxLength) return `${path} is longer than ${schema.maxLength}`;
		if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) return `${path} does not match the required pattern`;
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) return `${path} is below ${schema.minimum}`;
		if (typeof schema.maximum === "number" && value > schema.maximum) return `${path} is above ${schema.maximum}`;
	}
	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${path} has fewer than ${schema.minItems} items`;
		if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path} has more than ${schema.maxItems} items`;
		if (isObj(schema.items)) {
			for (let i = 0; i < value.length; i++) {
				const problem = resultProblem(schema.items, value[i], `${path}[${i}]`);
				if (problem) return problem;
			}
		}
	}
	if (isObj(value)) {
		const props = isObj(schema.properties) ? schema.properties : {};
		for (const key of Array.isArray(schema.required) ? (schema.required as string[]) : []) {
			if (!(key in value)) return `${path}.${key} is required`;
		}
		for (const [key, child] of Object.entries(value)) {
			if (isObj(props[key])) {
				const problem = resultProblem(props[key] as Schema, child, `${path}.${key}`);
				if (problem) return problem;
			} else if (schema.additionalProperties === false) {
				return `${path}.${key} is not an allowed property`;
			} else if (isObj(schema.additionalProperties)) {
				const problem = resultProblem(schema.additionalProperties, child, `${path}.${key}`);
				if (problem) return problem;
			}
		}
	}
	return null;
}
