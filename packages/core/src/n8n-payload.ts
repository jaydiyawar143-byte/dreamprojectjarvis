// ---------------------------------------------------------------------------
// A3 — one n8n payload, however its keys are ordered. Pure.
//
// An approval's hash already ignores object key order; the run's idempotency
// key did not, so `{a,b}` and `{b,a}` were two runs. `canonical` is the payload
// with every object's keys sorted: hashing it with the SAME function as before
// gives one key per payload, in the format already stored.
//
// Earlier releases hashed the payload as it happened to be written, and only
// the hash was kept. `orderings` lists every way it can have been written, so a
// stored run can still be found; `orderingCount` lets a caller decline to try.
//
// MEANING is JSON's: array order matters, `null` is not "absent", `"1"` is not
// `1`, `1.0` is `1`, `-0` is `0`, strings are compared as written. A value JSON
// cannot carry faithfully is refused rather than silently changed.
// ---------------------------------------------------------------------------

const MAX_DEPTH = 32;

export type N8nPayloadForms =
  | { ok: false; reason: string }
  | { ok: true; canonical: unknown; orderingCount: number; orderings(): Generator<unknown> };

/** Keys JavaScript always puts first, in numeric order: they have no other order. */
const isIndex = (key: string) => /^(0|[1-9]\d{0,9})$/.test(key) && Number(key) < 4294967295;

function unsupported(value: unknown, open: Set<object>, depth: number): string | null {
  if (value === null || typeof value === "boolean" || typeof value === "string") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : "a number that is not finite";
  if (typeof value !== "object") return `a value of type ${typeof value}`;
  if (open.has(value)) return "a circular structure";
  if (depth > MAX_DEPTH) return "too deeply nested a structure";
  const isArray = Array.isArray(value);
  if (isArray) {
    if (Object.keys(value).length !== value.length) return "an array with missing or extra items";
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return "an object that is not plain data";
    if (Object.getOwnPropertySymbols(value).length > 0) return "a symbol key";
  }
  open.add(value);
  for (const item of Object.values(value)) {
    const reason = unsupported(item, open, depth + 1);
    if (reason) return reason;
  }
  open.delete(value);
  return null;
}

/** An object with these entries in this order; `__proto__` stays ordinary data. */
function ordered(entries: Array<[string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  return out;
}

function canonicalOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalOf);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return ordered(Object.keys(record).sort().map((key) => [key, canonicalOf(record[key])]));
}

function countOrderings(value: unknown): number {
  if (value === null || typeof value !== "object") return 1;
  let count = 1;
  if (!Array.isArray(value)) {
    const named = Object.keys(value).filter((key) => !isIndex(key)).length;
    for (let i = 2; i <= named && count < Number.MAX_SAFE_INTEGER; i++) count *= i;
  }
  for (const item of Object.values(value)) count *= countOrderings(item);
  return Math.min(count, Number.MAX_SAFE_INTEGER);
}

function* permutations<T>(items: T[]): Generator<T[]> {
  if (items.length < 2) {
    yield items;
    return;
  }
  for (let i = 0; i < items.length; i++) {
    for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i]!, ...rest];
  }
}

/**
 * Every way to pick one form per item, items kept in place. An item with only
 * one form is left as it is; only the others are walked, so a long array costs
 * a copy per ordering rather than a walk. Backtracks with its own list of open
 * generators, so the length of an array never reaches the call stack; only
 * nesting does, and that is bounded by MAX_DEPTH.
 */
function* combinations(values: unknown[]): Generator<unknown[]> {
  const chosen = values.slice();
  const varying: number[] = [];
  values.forEach((value, i) => {
    if (countOrderings(value) > 1) varying.push(i);
  });
  if (varying.length === 0) {
    yield chosen;
    return;
  }
  const open: Array<Generator<unknown>> = [variants(values[varying[0]!])];
  let at = 0;
  while (at >= 0) {
    const next = open[at]!.next();
    if (next.done) {
      at--;
    } else {
      chosen[varying[at]!] = next.value;
      if (at === varying.length - 1) yield chosen.slice();
      else {
        at++;
        open[at] = variants(values[varying[at]!]);
      }
    }
  }
}

function* variants(value: unknown): Generator<unknown> {
  if (value === null || typeof value !== "object") {
    yield value;
    return;
  }
  if (Array.isArray(value)) {
    yield* combinations(value);
    return;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const named = keys.filter((key) => !isIndex(key));
  const indexed = keys.filter(isIndex);
  for (const items of combinations(keys.map((key) => record[key]))) {
    const byKey = new Map(keys.map((key, i) => [key, items[i]]));
    for (const order of permutations(named)) yield ordered([...indexed, ...order].map((key) => [key, byKey.get(key)]));
  }
}

export function n8nPayloadForms(payload: unknown): N8nPayloadForms {
  const reason = unsupported(payload, new Set(), 0);
  if (reason) return { ok: false, reason };
  return {
    ok: true,
    canonical: canonicalOf(payload),
    orderingCount: countOrderings(payload),
    orderings: () => variants(payload),
  };
}
