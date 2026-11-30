/** Compile-time exhaustiveness check for closed domain variants. */
export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}
