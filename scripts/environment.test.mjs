import assert from "node:assert/strict";
import test from "node:test";
import { validateEnvironment } from "./environment.mjs";

const productionAuthSecret = "SSzYj-celXpbS2EtZa-O5peWz2GgexyAlnLELc5J5n8";
const authSecretError = "AUTH_SECRET must be a generated value of 43 through 512 non-whitespace characters with at least 16 distinct characters; common placeholders are rejected.";

function productionEnvironment(overrides = {}) {
  return {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require&connection_limit=8&pool_timeout=10&connect_timeout=5",
    EDULOOP_DATABASE_PROVIDER: "postgresql",
    APP_VERSION: "2026.07.28",
    AUTH_SECRET: productionAuthSecret,
    AUTH_URL: "https://learn.example",
    RESEND_API_KEY: "re_test_key",
    AUTH_EMAIL_FROM: "EduLoop <accounts@learn.example>",
    LEGAL_ENTITY_NAME: "EduLoop Learning Ltd.",
    LEGAL_CONTACT_EMAIL: "privacy@learn.example",
    LEGAL_JURISDICTION: "Example jurisdiction",
    ...overrides,
  };
}

test("accepts local SQLite configuration", () => {
  assert.deepEqual(validateEnvironment({
    DATABASE_URL: "file:./dev.db",
    EDULOOP_DATABASE_PROVIDER: "sqlite",
    PORT: "3000",
  }), { errors: [], warnings: [], provider: "sqlite" });
});

test("accepts injected PostgreSQL production configuration", () => {
  const production = productionEnvironment({
    PORT: "8080",
    TRUSTED_PROXY_HOPS: "2",
  });

  test("accepts a private production deployment without public email or legal settings", () => {
    const environment = productionEnvironment({
      EDULOOP_PRIVATE_DEPLOYMENT: "true",
      RESEND_API_KEY: undefined,
      AUTH_EMAIL_FROM: undefined,
      LEGAL_ENTITY_NAME: undefined,
      LEGAL_CONTACT_EMAIL: undefined,
      LEGAL_JURISDICTION: undefined,
    });
    assert.deepEqual(validateEnvironment(environment), {
      errors: [],
      warnings: [],
      provider: "postgresql",
    });
    assert.deepEqual(validateEnvironment({
      ...environment,
      EDULOOP_PRIVATE_DEPLOYMENT: "yes",
    }).errors, [
      "EDULOOP_PRIVATE_DEPLOYMENT must be true or false.",
      "Production account email requires SENDMAIL_URL and SENDMAIL_TOKEN, or RESEND_API_KEY and AUTH_EMAIL_FROM.",
      "Production legal pages require LEGAL_ENTITY_NAME, LEGAL_CONTACT_EMAIL, and LEGAL_JURISDICTION.",
    ]);
  });
  assert.deepEqual(validateEnvironment(production), {
    errors: [],
    warnings: [],
    provider: "postgresql",
  });
  assert.deepEqual(validateEnvironment({
    ...production,
    APP_VERSION: "development",
  }).errors, [
    "APP_VERSION must be a non-placeholder release identifier of 1 through 128 letters, numbers, dots, underscores, or hyphens.",
  ]);
});

test("requires a generated production auth secret", () => {
  for (const AUTH_SECRET of [
    undefined,
    productionAuthSecret.slice(1),
    "x".repeat(43),
    ` ${productionAuthSecret}`,
    "replace-with-at-least-32-random-characters",
    "a-production-secret-with-at-least-32-characters",
    `${productionAuthSecret}${"x".repeat(470)}`,
  ]) {
    assert.deepEqual(validateEnvironment(productionEnvironment({ AUTH_SECRET })).errors, [
      authSecretError,
    ]);
  }
});

test("rejects provider drift and unsafe production SQLite", () => {
  const result = validateEnvironment({
    NODE_ENV: "production",
    DATABASE_URL: "file:./production.db",
    EDULOOP_DATABASE_PROVIDER: "postgresql",
    PORT: "70000",
  });
  assert.deepEqual(result.errors, [
    "EDULOOP_DATABASE_PROVIDER=postgresql does not match the DATABASE_URL provider sqlite.",
    "APP_VERSION is required in production.",
    authSecretError,
    "AUTH_URL is required in production.",
    "Production account email requires SENDMAIL_URL and SENDMAIL_TOKEN, or RESEND_API_KEY and AUTH_EMAIL_FROM.",
    "Production legal pages require LEGAL_ENTITY_NAME, LEGAL_CONTACT_EMAIL, and LEGAL_JURISDICTION.",
    "PORT must be an integer from 1 through 65535.",
  ]);
  assert.equal(result.warnings.length, 0);
});

test("requires a bounded log-safe release identity", () => {
  assert.deepEqual(validateEnvironment({
    DATABASE_URL: "file:./dev.db",
    APP_VERSION: "release/private value",
  }).errors, [
    "APP_VERSION must be a non-placeholder release identifier of 1 through 128 letters, numbers, dots, underscores, or hyphens.",
  ]);
  assert.deepEqual(validateEnvironment({
    DATABASE_URL: "file:./dev.db",
    APP_VERSION: `r${"x".repeat(128)}`,
  }).errors, [
    "APP_VERSION must be a non-placeholder release identifier of 1 through 128 letters, numbers, dots, underscores, or hyphens.",
  ]);
});

test("requires explicit production provider intent", () => {
  const result = validateEnvironment({
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require&connection_limit=8&pool_timeout=10&connect_timeout=5",
    APP_VERSION: "release",
    AUTH_SECRET: productionAuthSecret,
    AUTH_URL: "https://learn.example",
    RESEND_API_KEY: "re_test_key",
    AUTH_EMAIL_FROM: "accounts@learn.example",
    LEGAL_ENTITY_NAME: "EduLoop Learning Ltd.",
    LEGAL_CONTACT_EMAIL: "privacy@learn.example",
    LEGAL_JURISDICTION: "Example jurisdiction",
  });
  assert.deepEqual(result.errors, ["EDULOOP_DATABASE_PROVIDER is required in production."]);
});

test("rejects partial social provider configuration", () => {
  const result = validateEnvironment({
    DATABASE_URL: "file:./dev.db",
    AUTH_GOOGLE_ID: "client-id",
    RESEND_API_KEY: "re_test_key",
    LEGAL_CONTACT_EMAIL: "not-an-email",
    FACEBOOK_GRAPH_API_VERSION: "23",
  });
  assert.deepEqual(result.errors, [
    "Account email requires both RESEND_API_KEY and AUTH_EMAIL_FROM.",
    "LEGAL_CONTACT_EMAIL must be a valid email address.",
    "Google social login requires both AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET.",
    "FACEBOOK_GRAPH_API_VERSION must look like v23.0.",
  ]);
});

test("rejects an invalid trusted proxy depth", () => {
  const result = validateEnvironment({
    DATABASE_URL: "file:./dev.db",
    TRUSTED_PROXY_HOPS: "0",
  });
  assert.deepEqual(result.errors, [
    "TRUSTED_PROXY_HOPS must be an integer from 1 through 10.",
  ]);
});

test("permits a loopback production database without transport TLS", () => {
  const result = validateEnvironment({
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:password@127.0.0.1:5432/eduloop?connection_limit=8&pool_timeout=10&connect_timeout=5",
    EDULOOP_DATABASE_PROVIDER: "postgresql",
    APP_VERSION: "release",
    AUTH_SECRET: productionAuthSecret,
    AUTH_URL: "https://learn.example",
    RESEND_API_KEY: "re_test_key",
    AUTH_EMAIL_FROM: "accounts@learn.example",
    LEGAL_ENTITY_NAME: "EduLoop Learning Ltd.",
    LEGAL_CONTACT_EMAIL: "privacy@learn.example",
    LEGAL_JURISDICTION: "Example jurisdiction",
  });
  assert.deepEqual(result, { errors: [], warnings: [], provider: "postgresql" });
});

test("rejects an unencrypted or certificate-unverified remote production database", () => {
  const production = {
    NODE_ENV: "production",
    EDULOOP_DATABASE_PROVIDER: "postgresql",
    APP_VERSION: "release",
    AUTH_SECRET: productionAuthSecret,
    AUTH_URL: "https://learn.example",
    RESEND_API_KEY: "re_test_key",
    AUTH_EMAIL_FROM: "accounts@learn.example",
    LEGAL_ENTITY_NAME: "EduLoop Learning Ltd.",
    LEGAL_CONTACT_EMAIL: "privacy@learn.example",
    LEGAL_JURISDICTION: "Example jurisdiction",
  };

  assert.deepEqual(validateEnvironment({
    ...production,
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?connection_limit=8&pool_timeout=10&connect_timeout=5",
  }).errors, [
    "Remote production PostgreSQL requires sslmode=require, verify-ca, or verify-full.",
  ]);
  assert.deepEqual(validateEnvironment({
    ...production,
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require&sslaccept=accept_invalid_certs&connection_limit=8&pool_timeout=10&connect_timeout=5",
  }).errors, [
    "Remote production PostgreSQL must not disable TLS certificate validation.",
  ]);
  assert.deepEqual(validateEnvironment({
    ...production,
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require&sslmode=disable&connection_limit=8&pool_timeout=10&connect_timeout=5",
  }).errors, [
    "Remote production PostgreSQL requires sslmode=require, verify-ca, or verify-full.",
  ]);
});

test("requires bounded production PostgreSQL pool and connection timeouts", () => {
  const production = {
    NODE_ENV: "production",
    EDULOOP_DATABASE_PROVIDER: "postgresql",
    APP_VERSION: "release",
    AUTH_SECRET: productionAuthSecret,
    AUTH_URL: "https://learn.example",
    RESEND_API_KEY: "re_test_key",
    AUTH_EMAIL_FROM: "accounts@learn.example",
    LEGAL_ENTITY_NAME: "EduLoop Learning Ltd.",
    LEGAL_CONTACT_EMAIL: "privacy@learn.example",
    LEGAL_JURISDICTION: "Example jurisdiction",
  };

  assert.deepEqual(validateEnvironment({
    ...production,
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require",
  }).errors, [
    "Production PostgreSQL DATABASE_URL requires exactly one connection_limit parameter.",
    "Production PostgreSQL DATABASE_URL requires exactly one pool_timeout parameter.",
    "Production PostgreSQL DATABASE_URL requires exactly one connect_timeout parameter.",
  ]);
  assert.deepEqual(validateEnvironment({
    ...production,
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require&connection_limit=0&pool_timeout=0&connect_timeout=31",
  }).errors, [
    "Production PostgreSQL connection_limit must be an integer from 1 through 100.",
    "Production PostgreSQL pool_timeout must be an integer from 1 through 30.",
    "Production PostgreSQL connect_timeout must be an integer from 1 through 30.",
  ]);
  assert.deepEqual(validateEnvironment({
    ...production,
    DATABASE_URL: "postgresql://user:password@database:5432/eduloop?sslmode=require&connection_limit=5&connection_limit=6&pool_timeout=10&connect_timeout=5",
  }).errors, [
    "Production PostgreSQL DATABASE_URL requires exactly one connection_limit parameter.",
  ]);
});

test("rejects a malformed PostgreSQL database URL before startup", () => {
  assert.deepEqual(validateEnvironment({
    DATABASE_URL: "postgresql:not-a-network-database",
    EDULOOP_DATABASE_PROVIDER: "postgresql",
  }).errors, [
    "DATABASE_URL must be a valid PostgreSQL URL with a host and database name.",
  ]);
});

test("validates optional observability settings", () => {
  const base = { DATABASE_URL: "file:./dev.db", EDULOOP_DATABASE_PROVIDER: "sqlite" };
  assert.deepEqual(validateEnvironment({ ...base, METRICS_TOKEN: "m".repeat(40), ALERT_WEBHOOK_URL: "https://hooks.example/alert", SLOW_QUERY_MS: "250" }).errors, []);
  const invalid = validateEnvironment({ ...base, METRICS_TOKEN: "short", ALERT_WEBHOOK_URL: "http://hooks.example", SLOW_QUERY_MS: "0" }).errors;
  assert.ok(invalid.some((error) => error.startsWith("METRICS_TOKEN")));
  assert.ok(invalid.some((error) => error.startsWith("ALERT_WEBHOOK_URL")));
  assert.deepEqual(validateEnvironment({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector:4318" }).errors, []);
  assert.deepEqual(validateEnvironment({ ...base, QUESTION_ASSET_ORIGIN: "https://assets.example/content" }).errors, []);
  assert.ok(validateEnvironment({ ...base, QUESTION_ASSET_ORIGIN: "https://assets.example/?sv=sig" }).errors.some((error) => error.startsWith("QUESTION_ASSET_ORIGIN")));
  assert.ok(validateEnvironment({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "otel-collector:4318" }).errors.some((error) => error.startsWith("OTEL_EXPORTER_OTLP_ENDPOINT")));
  assert.ok(invalid.some((error) => error.startsWith("SLOW_QUERY_MS")));
});

test("accepts the sendmail transport instead of Resend and validates its pair", () => {
  const sendmail = productionEnvironment({
    RESEND_API_KEY: undefined,
    AUTH_EMAIL_FROM: undefined,
    SENDMAIL_URL: "http://172.30.0.1:10025",
    SENDMAIL_TOKEN: "a".repeat(64),
  });
  assert.deepEqual(validateEnvironment(sendmail).errors, []);
  assert.ok(validateEnvironment({ ...sendmail, SENDMAIL_TOKEN: undefined }).errors.includes(
    "The sendmail transport requires both SENDMAIL_URL and SENDMAIL_TOKEN.",
  ));
  assert.ok(validateEnvironment({ ...sendmail, SENDMAIL_URL: "ftp://mail" }).errors.includes(
    "SENDMAIL_URL must be an http(s) origin such as http://172.30.0.1:10025.",
  ));
});
