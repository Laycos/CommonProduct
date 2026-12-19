import type { z } from "zod";
import { ProductError } from "../contracts/errors.js";

export function parseInput<S extends z.ZodTypeAny>(schema: S, input: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new ProductError("INVALID_ARGUMENT", {
      message: `Invalid ${what}: ${r.error.issues.map((i) => `${i.path.join(".") || "<root>"} ${i.message}`).join("; ")}`,
      details: { issues: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
    });
  }
  return r.data;
}
