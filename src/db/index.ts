import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient, type QueryConfig } from "pg";
import * as schema from "./schema";
import {
  captureTenantScope,
  currentTenantScope,
  runInTenantScope,
  type TenantScope,
} from "./tenant-context";

const databaseUrl = process.env.DATABASE_URL;
const queryScope = Symbol("opspilot.queryScope");

type ScopedConfig = QueryConfig<unknown[]> & {
  [queryScope]?: TenantScope;
};
type QueryCallback = (error: Error | null, result?: unknown) => void;

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

const poolMax = Number(process.env.DB_POOL_MAX || 8);
if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 50)
  throw new Error("DB_POOL_MAX must be an integer between 1 and 50.");

function createPool(): Pool {
  const bindings = new WeakMap<PoolClient, TenantScope>();
  const rawPool = new Pool({
    connectionString: databaseUrl,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 20_000,
    query_timeout: 18_000,
    keepAlive: true,
    application_name: process.env.OPSPILOT_SERVICE || "opspilot-web",
  });

  const bindScope = async (client: PoolClient, scope: TenantScope) => {
    const previous = bindings.get(client);
    if (
      previous &&
      previous.tenantId === scope.tenantId &&
      previous.userId === scope.userId
    )
      return;
    const original = (
      client as PoolClient & {
        __opspilotRawQuery: (
          text: string,
          values: string[],
        ) => Promise<unknown>;
      }
    ).__opspilotRawQuery;
    await original(
      "SELECT set_config('opspilot.tenant_id', $1, false), set_config('opspilot.user_id', $2, false)",
      [String(scope.tenantId ?? ""), String(scope.userId ?? "")],
    );
    bindings.set(client, { ...scope });
  };

  rawPool.on("connect", (client) => {
    const original = client.query.bind(client) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    Object.defineProperty(client, "__opspilotRawQuery", {
      value: (text: string, values: string[]) => original(text, values),
    });

    const scoped = (...input: unknown[]) => {
      const config = input[0];
      if (
        config &&
        typeof config === "object" &&
        "submit" in config &&
        typeof (config as { submit?: unknown }).submit === "function"
      )
        throw new Error("Streaming pg Submittable queries are not supported.");
      const callback =
        typeof input.at(-1) === "function"
          ? (input.pop() as QueryCallback)
          : undefined;
      // Pool.query carries the pre-queue scope on its config. Checked-out
      // clients read the active ALS on every statement so a transaction can
      // activate a newly-created tenant after its initial checkout.
      const scope =
        (config && typeof config === "object"
          ? (config as ScopedConfig)[queryScope]
          : undefined) ?? currentTenantScope();
      const statementText =
        typeof config === "string"
          ? config
          : config && typeof config === "object" && "text" in config
            ? String((config as { text?: unknown }).text || "")
            : "";
      if (/^\s*ROLLBACK\b/i.test(statementText)) {
        // Session-level SET inside a failed multi-scope transaction is undone
        // by ROLLBACK. Never issue bindScope's SET in an aborted transaction,
        // and force the next borrower/statement to rebind the reverted GUCs.
        return runInTenantScope(scope, () => {
          if (callback) {
            void (original as unknown as (...args: unknown[]) => void)(
              ...input,
              (error: Error | null, result?: unknown) => {
                bindings.delete(client);
                runInTenantScope(scope, () => callback(error, result));
              },
            );
            return undefined;
          }
          return (original(...input) as Promise<unknown>).finally(() =>
            bindings.delete(client),
          );
        });
      }
      return runInTenantScope(scope, () => {
        if (callback) {
          void bindScope(client, scope).then(
            () => {
              void (original as unknown as (...args: unknown[]) => void)(
                ...input,
                (error: Error | null, result?: unknown) =>
                  runInTenantScope(scope, () => callback(error, result)),
              );
            },
            (error: Error) => runInTenantScope(scope, () => callback(error)),
          );
          return undefined;
        }
        return bindScope(client, scope).then(() => original(...input));
      });
    };
    client.query = scoped as PoolClient["query"];
  });

  const scopedQuery = (...input: unknown[]) => {
    if (typeof input[0] === "function")
      throw new Error("Invalid PostgreSQL query arguments.");
    const config = input[0];
    if (
      config &&
      typeof config === "object" &&
      "submit" in config &&
      typeof (config as { submit?: unknown }).submit === "function"
    )
      throw new Error("Streaming pg Submittable queries are not supported.");
    const scope = captureTenantScope();
    const callback =
      typeof input[1] === "function"
        ? (input[1] as QueryCallback)
        : typeof input[2] === "function"
          ? (input[2] as QueryCallback)
          : undefined;
    const values = typeof input[1] === "function" ? undefined : input[1];
    const normalized: ScopedConfig =
      typeof config === "string"
        ? { text: config }
        : { ...(config as QueryConfig<unknown[]>) };
    if (values !== undefined)
      normalized.values = values as QueryConfig<unknown[]>["values"];
    // Capture before Pool.query can enqueue: node-postgres resumes waiters in
    // the async context of whichever request releases a connection.
    Object.defineProperty(normalized, queryScope, { value: scope });
    return runInTenantScope(scope, () => {
      if (callback) {
        rawPool.query(normalized, (error: Error | null, result: unknown) =>
          runInTenantScope(scope, () => callback(error, result)),
        );
        return undefined;
      }
      return new Promise((resolve, reject) => {
        rawPool.query(normalized, (error: Error | null, result: unknown) =>
          runInTenantScope(scope, () =>
            error ? reject(error) : resolve(result),
          ),
        );
      });
    });
  };

  const scopedConnect = (callback?: unknown) => {
    const scope = captureTenantScope();
    type Release = (err?: Error | boolean) => void;
    const acquire = (
      done: (
        error: Error | null,
        client?: PoolClient,
        release?: Release,
      ) => void,
    ) => {
      rawPool.connect((error, client, release) => {
        runInTenantScope(scope, () => {
          if (error || !client) {
            done(error ?? new Error("PostgreSQL client acquisition failed."));
            return;
          }
          let released = false;
          const releaseScoped: Release = (err) => {
            if (released) return;
            released = true;
            release(err);
          };
          const scopedClient = new Proxy(client, {
            get(target, property, receiver) {
              if (property === "release") return releaseScoped;
              const value = Reflect.get(target, property, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          done(null, scopedClient, releaseScoped);
        });
      });
    };
    if (typeof callback === "function") {
      acquire((error, client, release) =>
        (
          callback as (
            error: Error | null,
            client?: PoolClient,
            release?: Release,
          ) => void
        )(error, client, release),
      );
      return undefined;
    }
    return runInTenantScope(
      scope,
      () =>
        new Promise<PoolClient>((resolve, reject) => {
          acquire((error, client) => {
            if (error || !client) reject(error);
            else resolve(client);
          });
        }),
    );
  };

  return new Proxy(rawPool, {
    get(target, property, receiver) {
      if (property === "query") return scopedQuery as Pool["query"];
      if (property === "connect") return scopedConnect as Pool["connect"];
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export const pool = globalForDb.__arenaNextJsPostgresqlPool ?? createPool();

if (process.env.NODE_ENV !== "production") {
  globalForDb.__arenaNextJsPostgresqlPool = pool;
}

export const db = drizzle(pool, { schema });

export type Database = Pick<
  typeof db,
  "insert" | "update" | "delete" | "select" | "execute"
>;
