# Server Agent Instructions

- `/api/models` is the server-facing unified catalog endpoint.
- It must use `@snarkroute/model-catalog` for curated model metadata.
- Do not change legacy provider endpoints unless explicitly requested.
- Do not merge live provider catalogs into `/api/models` unless the task explicitly asks.
- Do not infer model type, icon, or parameters in server routes.

## Tests

- `npx vitest run` in this folder is safe at any time: `test/isolation.ts` cuts every test off from running services, the
  internet, the owner's programs, keys and files. Writes go to a temporary folder. Never remove it from `vitest.config.ts`
  and never catch «Изоляция тестов» errors to make a test pass: fix the path the code uses.
- New server data belongs under `serverDataPath(...)` (`src/server-paths.ts`), not `join(process.cwd(), "data", ...)`.
- Tests of real AnyMove, SnarkSculpt and C++ styles run only with `SNARKROUTE_TEST_ALLOW_LIVE=1`, one file at a time, on the
  owner's word.
