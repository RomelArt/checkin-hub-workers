import { AsyncLocalStorage } from 'node:async_hooks';

// The upstream synchronous store API is retained. Each request/alarm uses its
// own DO's SQLite handle; no mutable global database pointer is used.
const runtimeContext = new AsyncLocalStorage();
export const currentRuntime = () => runtimeContext.getStore();
export const withRuntime = (runtime, task) => runtimeContext.run(runtime, task);
export function defer(promise) {
  currentRuntime()?.waitUntil(promise);
  return promise;
}
