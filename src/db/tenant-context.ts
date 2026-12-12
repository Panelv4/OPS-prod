import { AsyncLocalStorage } from "node:async_hooks";
import { withRequestTelemetry } from "@/lib/observability";

export interface TenantScope {
  tenantId: number | null;
  userId: number | null;
}

const EMPTY_SCOPE: Readonly<TenantScope> = {
  tenantId: null,
  userId: null,
};
const globalScope = globalThis as typeof globalThis & {
  __opspilotExplicitScope?: AsyncLocalStorage<Readonly<TenantScope>>;
  __opspilotBoundaryScope?: AsyncLocalStorage<TenantScope>;
};
const explicitStorage =
  globalScope.__opspilotExplicitScope ??
  new AsyncLocalStorage<Readonly<TenantScope>>();
const boundaryStorage =
  globalScope.__opspilotBoundaryScope ?? new AsyncLocalStorage<TenantScope>();
globalScope.__opspilotExplicitScope = explicitStorage;
globalScope.__opspilotBoundaryScope = boundaryStorage;

function validIds(tenantId: number | null, userId: number | null) {
  return (
    (tenantId === null || (Number.isInteger(tenantId) && tenantId > 0)) &&
    (userId === null || (Number.isInteger(userId) && userId > 0))
  );
}

/**
 * Create a private, bindable scope for one unit of work (an HTTP request or a
 * CLI seed run). The boundary is entered synchronously, before any await, so a
 * nested authentication function can safely bind only this unit's mutable scope.
 */
export function withTenantScopeBoundary<Args extends unknown[], Result>(
  fn: (...args: Args) => Promise<Result> | Result,
): (...args: Args) => Promise<Result> {
  return (...args: Args) =>
    boundaryStorage.run(
      { tenantId: null, userId: null },
      async () => await fn(...args),
    );
}

/** Uniform Next.js route-entry boundary. */
export function withRequestScope<T extends unknown[], R extends Response>(
  fn: (request: Request, ...args: T) => Promise<R> | R,
) {
  const scoped = withTenantScopeBoundary(fn);
  return (request: Request, ...args: T): Promise<R> =>
    withRequestTelemetry(request, () => scoped(request, ...args)) as Promise<R>;
}

/** Server-side authentication/seeding only; never pass unverified client IDs. */
export function bindTenantScope(
  tenantId: number | null,
  userId: number | null,
): void {
  if (!validIds(tenantId, userId) || (tenantId === null && userId === null))
    throw new Error("Invalid server tenant scope");
  const boundary = boundaryStorage.getStore();
  if (!boundary)
    throw new Error("Tenant scope binding requires a unit-of-work boundary");
  boundary.tenantId = tenantId;
  boundary.userId = userId;
}

export function clearBoundTenantScope(): void {
  const boundary = boundaryStorage.getStore();
  if (!boundary)
    throw new Error("Tenant scope clearing requires a unit-of-work boundary");
  boundary.tenantId = null;
  boundary.userId = null;
}

export function currentTenantScope(): Readonly<TenantScope> {
  return (
    explicitStorage.getStore() ?? boundaryStorage.getStore() ?? EMPTY_SCOPE
  );
}

export function captureTenantScope(): TenantScope {
  return { ...currentTenantScope() };
}

/** Restore a scope captured before a connection-pool wait can switch async context. */
export function runInTenantScope<T>(scope: TenantScope, fn: () => T): T {
  return explicitStorage.run(scope, fn);
}

/** Explicit immutable scope for workers, onboarding, webhooks and operator jobs. */
export function withTenantScope<T>(
  scope: { tenantId: number; userId?: number | null },
  fn: () => Promise<T> | T,
): Promise<T> {
  if (!validIds(scope.tenantId, scope.userId ?? null))
    throw new Error("Invalid server tenant scope");
  // Await thenables (including Drizzle builders) inside ALS; returning one
  // directly from an async function assimilates it after run() has exited.
  return explicitStorage.run(
    { tenantId: scope.tenantId, userId: scope.userId ?? null },
    async () => await fn(),
  );
}

/** Test/migration guard: explicitly hide any ambient boundary or tenant scope. */
export function withoutTenantScope<T>(fn: () => Promise<T> | T): Promise<T> {
  return explicitStorage.run(EMPTY_SCOPE, async () => await fn());
}
