// Pure logic (no FS): three-bucket layering SHARED <- per-machine <- LOCAL.
// Generic layering only; Claude-specific field classification lives in the adapter.
// → wiki/overlay-and-secrets.md

/** SHARED is committed; the other two never leave the machine. */
export type Bucket = "shared" | "per-machine" | "local";

export type JsonObject = Record<string, unknown>;

/** Deep merge, later wins. Plain objects merge; arrays and scalars replace. */
export function layer(...objs: ReadonlyArray<JsonObject | undefined>): JsonObject {
  return objs.reduce<JsonObject>((acc, o) => (o ? mergeTwo(acc, o) : acc), {});
}

function mergeTwo(a: JsonObject, b: JsonObject): JsonObject {
  const out: JsonObject = { ...a };
  for (const [k, v] of Object.entries(b)) {
    // explicit undefined = "no opinion", not "unset" — a later layer never wipes by omission.
    if (v === undefined) continue;
    const prev = out[k];
    out[k] = isPlainObject(prev) && isPlainObject(v) ? mergeTwo(prev, v) : v;
  }
  return out;
}

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Push commits only SHARED. `bucketOf` comes from the adapter (store-specific knowledge). */
export function selectShared<T>(items: readonly T[], bucketOf: (item: T) => Bucket): T[] {
  return items.filter((item) => bucketOf(item) === "shared");
}
