// Session-local. A single cancelled waiter must not abort another tool's request.
export function sessionCache(capacity, now = Date.now) {
  const pending = new Map(),
    saved = new Map();
  return async (key, signal, load) => {
    signal?.throwIfAborted();
    const hit = saved.get(key);
    if (hit?.until > now()) return hit.value;
    saved.delete(key);
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, users: 0 };
      pending.set(key, job);
      job.promise = Promise.resolve()
        .then(async () => {
          controller.signal.throwIfAborted();
          const { value, ttl } = await load(controller.signal);
          controller.signal.throwIfAborted();
          if (ttl > 0) {
            if (saved.size >= capacity) saved.delete(saved.keys().next().value);
            saved.set(key, { value, until: now() + ttl });
          }
          return value;
        })
        .finally(() => {
          if (pending.get(key) === job) pending.delete(key);
        });
    }
    job.users++;
    if (!signal) return job.promise;
    let cancel;
    const stopped = new Promise((_, reject) => {
      cancel = () => {
        reject(signal.reason);
        // Detach synchronously so an immediate retry cannot join an abandoned request.
        if (--job.users === 0 && pending.get(key) === job) {
          pending.delete(key);
          job.controller.abort();
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([job.promise, stopped]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
}
