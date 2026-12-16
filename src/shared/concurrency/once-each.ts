// One run of an asynchronous job per key: callers asking again while it runs (or after it worked) share its promise.

/** Calls `make` once per key and shares the promise; a rejected promise is forgotten so the next call tries again. */
export function onceEach<K, V>(make: (k: K) => Promise<V>): (k: K) => Promise<V> {
  const started = new Map<K, Promise<V>>();
  return (key) => {
    const known = started.get(key);
    if (known) return known;
    const next = make(key);
    started.set(key, next);
    next.catch(() => {
      if (started.get(key) === next) started.delete(key);
    });
    return next;
  };
}
