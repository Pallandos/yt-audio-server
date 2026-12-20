const port = process.env.PORT || '26539';
const authToken = process.env.AUTH_TOKEN?.trim();
const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};

try {
  const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
    headers,
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) {
    console.error(`Healthcheck failed: HTTP ${response.status}`);
    process.exit(1);
  }
  const body = await response.json();
  if (!body || body.ok !== true) {
    console.error('Healthcheck failed: response was not ok');
    process.exit(1);
  }
  console.log(
    `Healthcheck ok (${body.readiness?.ready ? 'ready' : 'degraded'})`,
  );
} catch (error) {
  console.error(
    `Healthcheck failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
