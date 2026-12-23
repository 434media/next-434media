/**
 * Puts a fake in the require cache for a module before the code under test loads it, so a route handler can be called
 * offline: nothing real (Firestore, a request scope) is reached. Call it before importing the route, with the path from
 * `require.resolve`.
 */
export function stubModule(path: string, exports: Record<string, unknown>): void {
  require.cache[path] = { id: path, filename: path, path, loaded: true, exports, children: [], paths: [] } as unknown as NodeModule
}
