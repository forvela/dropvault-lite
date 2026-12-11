const windowMs = 60_000;
// Allow the demo's 300 concurrent players even behind a common NAT.
const attemptsPerIp = 600;
const attemptsPerIdentity = 8;
const maxBuckets = 20_000;

type Bucket = { attempts: number; expiresAt: number };

export function createLoginRateLimit() {
  const buckets = new Map<string, Bucket>();
  let nextSweep = 0;

  // Returns Retry-After seconds when limited; otherwise records this attempt.
  return (ip: string, email: string, now: number): number | null => {
    if (now >= nextSweep) {
      for (const [key, bucket] of buckets) if (bucket.expiresAt <= now) buckets.delete(key);
      nextSweep = now + windowMs;
    }
    const keys = [JSON.stringify([ip]), JSON.stringify([ip, email])];
    const limits = [attemptsPerIp, attemptsPerIdentity];
    const current = keys.map((key) => {
      const bucket = buckets.get(key);
      if (bucket && bucket.expiresAt <= now) {
        buckets.delete(key);
        return undefined;
      }
      return bucket;
    });
    let retryAfter = 0;
    for (let i = 0; i < limits.length; i++) {
      const bucket = current[i];
      if (bucket && bucket.attempts >= limits[i])
        retryAfter = Math.max(retryAfter, Math.ceil((bucket.expiresAt - now) / 1000));
    }
    if (retryAfter) return retryAfter;
    if (buckets.size + current.filter((bucket) => !bucket).length > maxBuckets)
      return Math.max(1, Math.ceil((nextSweep - now) / 1000));

    for (let i = 0; i < keys.length; i++) {
      const bucket = current[i];
      if (bucket) bucket.attempts++;
      else buckets.set(keys[i], { attempts: 1, expiresAt: now + windowMs });
    }
    return null;
  };
}
