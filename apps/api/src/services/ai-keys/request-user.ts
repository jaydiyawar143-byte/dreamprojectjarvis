// The signed-in user of the request being served, for code too deep to be
// handed it. Set only by the auth middleware, from a verified token. Work that
// no request started (schedulers, briefings) has none.
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage<string>();

export function runAsUser<T>(userId: string, fn: () => T): T {
  return store.run(userId, fn);
}

export function currentUserId(): string | undefined {
  return store.getStore();
}
