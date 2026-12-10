# Codex native exporter

The TOML file is a fragment for user-level configuration, not a complete replacement. Current Codex ignores telemetry routing in project-local configuration. The live-validation script instead supplies native `-c` overrides to the basic validation session, leaving the user's settings and ChatGPT authentication unchanged.

Each signal uses its own `/v1/logs`, `/v1/metrics` or `/v1/traces` endpoint. All three tables require `protocol = "binary"` for this receiver. Replace the placeholder with a telemetry-only ingestion credential and use authenticated HTTPS for a remote receiver.

Prompt, final response and Guardian rationale logging are disabled. The tool result byte limit is zero. This does not imply that every other native event is free of sensitive metadata, so server-side filtering and retention remain necessary.

On Windows, the validation runner uses the existing Codex executable and selects `-c windows.sandbox="mxc"` for that invocation. It retains `--sandbox workspace-write` and managed restrictions. This resolved the legacy elevated runtime provisioning failure in the recorded validation without installing another Codex binary, changing services or editing persistent settings. The existing CLI and Windows environment must support MXC; the runner does not install it or enable a helper fallback. See the [official Windows sandbox documentation](https://learn.chatgpt.com/docs/windows/windows-sandbox) and the [native validation evidence](../../docs/integrations/LIVE_VALIDATION.md).

The example was checked against the installed Codex `0.174.0-alpha.17` [configuration schema](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/config.schema.json) and the [current configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference). Restore the previous user fragment or end the process to revert telemetry overrides.

The optional lifecycle scenario runs with `node scripts/live-validation.mjs codex --lifecycle`. It uses normal native history for harmless test sessions because the installed alpha cannot fork or resume an ephemeral session without a rollout. This changes neither persistent settings nor authentication. Native Codex history is separate from the gateway and sanitized fixtures, which do not retain raw conversation/tool content. See the [lifecycle evidence and limits](../../docs/integrations/LIFECYCLE_VALIDATION.md).

Saved-session restart is checked with `node scripts/restart-validation.mjs codex`. It intentionally uses normal native history and launches a distinct process to resume the exact test session. See the [restart evidence and scope](../../docs/integrations/RESTART_VALIDATION.md).
