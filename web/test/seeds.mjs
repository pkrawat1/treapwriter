// The seeds of a random test, `from` to `to`, or the one of TPW_SEED to run a
// script that failed again on its own.
export function seeds(from, to) {
  const one = process.env.TPW_SEED;
  if (one) return [Number(one)];
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}
