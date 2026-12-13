import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import {
  postgresConnectionConfig,
  SUPABASE_ROOT_CA,
} from "../src/db/postgres-tls";

const FINGERPRINT =
  "80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA";

test("the pinned Supabase root matches the published CA", () => {
  const cert = new X509Certificate(SUPABASE_ROOT_CA);
  assert.equal(cert.fingerprint256, FINGERPRINT);
  assert.equal(cert.ca, true);
  assert.match(cert.subject, /Supabase Root 2021 CA/);
});

test("the Supabase pooler uses the pinned CA and strips conflicting URL TLS options", () => {
  const config = postgresConnectionConfig(
    "postgresql://runtime.project:secret%40value@aws-1-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require&sslrootcert=wrong&ssl=false&uselibpqcompat=true&application_name=opspilot-web",
  );
  assert.equal(
    config.connectionString,
    "postgresql://runtime.project:secret%40value@aws-1-ap-south-1.pooler.supabase.com:5432/postgres?application_name=opspilot-web",
  );
  assert.deepEqual(config.ssl, {
    ca: SUPABASE_ROOT_CA,
    rejectUnauthorized: true,
  });
  const pool = new Pool(config);
  assert.deepEqual(pool.options.ssl, config.ssl);
  void pool.end();
});

test("direct Supabase endpoints are also pinned and do not disable TLS", () => {
  const config = postgresConnectionConfig(
    "postgres://postgres@db.example.supabase.co:5432/postgres?sslmode=disable",
  );
  assert.equal(
    config.connectionString,
    "postgres://postgres@db.example.supabase.co:5432/postgres",
  );
  assert.deepEqual(config.ssl, {
    ca: SUPABASE_ROOT_CA,
    rejectUnauthorized: true,
  });
});

test("non-Supabase and local connection strings are unchanged", () => {
  for (const url of [
    "postgres://postgres@127.0.0.1:5432/opspilot_test",
    "postgres://user@db.example.com/postgres?sslmode=require",
    "postgres://user@evilpooler.supabase.com/postgres?sslmode=require",
    undefined,
  ]) {
    assert.deepEqual(postgresConnectionConfig(url), { connectionString: url });
  }
});
