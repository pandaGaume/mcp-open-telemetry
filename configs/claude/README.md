# Claude Code native exporter

The JSON file is a configuration fragment to merge into user or administrator settings, not a replacement settings file. For a reversible test, use environment variables in a new terminal or the supplied live-validation script. No persistent settings are changed by that script.

Use the receiver's actual HTTPS address for remote deployment, and provision a telemetry-only source token. Never substitute an Anthropic inference credential. The loopback URL is for a receiver on the same machine. Beta traces are enabled explicitly and may differ by installed version.

Prompt, assistant response, tool argument, tool content and raw API body collection remain disabled. The server applies its own privacy processing before storage. Session identifiers can still arrive and must be treated as sensitive metadata.

Restore the previous settings or close the test terminal to revert a manual change. Follow the [official monitoring documentation](https://code.claude.com/docs/en/monitoring-usage) for supported settings and precedence. Repository-level settings cannot choose telemetry routing in current versions.

The optional lifecycle scenario runs with `node scripts/live-validation.mjs claude --lifecycle`. It supplies one custom subagent in the native CLI arguments and uses the built-in stream protocol for interruption and same-session continuation. No SDK, hook process or extra client is installed. Native protocol evidence is classified separately from exported telemetry in the [lifecycle report](../../docs/integrations/LIFECYCLE_VALIDATION.md).

Saved-session restart is checked with `node scripts/restart-validation.mjs claude`. It intentionally uses normal native history and launches a distinct process to resume the exact test session. See the [restart evidence and scope](../../docs/integrations/RESTART_VALIDATION.md).
