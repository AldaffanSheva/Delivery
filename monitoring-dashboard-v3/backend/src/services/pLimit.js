/**
 * Tiny concurrency limiter (no external dep).
 * Usage:
 *   const limit = pLimit(4);
 *   await Promise.all(items.map(i => limit(() => work(i))));
 */
export default function pLimit(max) {
  if (!Number.isFinite(max) || max < 1) max = 1;
  let active = 0;
  const queue = [];

  const next = () => {
    if (active >= max || queue.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(
        (v) => {
          active -= 1;
          resolve(v);
          next();
        },
        (e) => {
          active -= 1;
          reject(e);
          next();
        },
      );
  };

  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}
