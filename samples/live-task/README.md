# Native telemetry validation task

`scripts/live-validation.mjs` creates separate `.local/live-validation/claude/` and `.local/live-validation/codex/` directories, which Git ignores. Each contains the same deliberately incorrect `sum.mjs` and a Node test, with no external packages. The native agent reads them, fixes addition and runs the test using its existing authentication and default model.

Run the validation script from the repository root after building. It uses only per-process environment variables or native command-line telemetry overrides. It starts a temporary local authenticated receiver and test broker, reads observations through MCP, and writes sanitized evidence. It does not update persistent agent settings or sign in an agent.

```sh
node scripts/live-validation.mjs
```

Pass `claude` or `codex` to validate one source. Override `CLAUDE_BIN` or `CODEX_BIN` if the existing executable is elsewhere. Each native task has a three-minute limit. Authentication or policy failures remain blocked results; the script never bypasses permissions or installs an agent.
