/** Time-sortable identifiers compatible with CommonBase object ids ([A-Za-z0-9_-]{1,128}). */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) return c.getRandomValues(out);
  for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

export type IdGenerator = (prefix: string) => string;

/** ULID-like: 10 chars of millisecond time + 16 chars of randomness, prefixed. */
export function createIdGenerator(now: () => number = () => Date.now()): IdGenerator {
  let lastTime = -1;
  let lastRandom: number[] = [];
  return (prefix: string) => {
    let t = now();
    let rnd: number[];
    if (t <= lastTime) {
      // monotonic within the same millisecond
      t = lastTime;
      rnd = lastRandom.slice();
      for (let i = rnd.length - 1; i >= 0; i--) {
        if (rnd[i]! < 31) {
          rnd[i]! += 1;
          break;
        }
        rnd[i] = 0;
      }
    } else {
      const bytes = randomBytes(16);
      rnd = Array.from(bytes, (b) => b % 32);
    }
    lastTime = t;
    lastRandom = rnd;
    let time = "";
    let x = t;
    for (let i = 0; i < 10; i++) {
      time = ALPHABET[x % 32] + time;
      x = Math.floor(x / 32);
    }
    return `${prefix}_${time}${rnd.map((r) => ALPHABET[r]).join("")}`;
  };
}
