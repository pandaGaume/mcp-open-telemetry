# Brand assets

The visual presentation follows mcp-cache: a cyan and blue pixel panda, the shared MCP Broker Family insignia, local status/version badges and a centered README masthead.

| Asset                 | Provenance                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| logo.png              | New telemetry variant generated with the built-in imagegen tool, using mcp-cache/docs/assets/logo.png as the reference |
| mcp-broker-family.png | Copied unchanged from mcp-cache/docs/assets at commit e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9                         |
| mcp-broker-badge.svg  | Locally authored badge recording the audited broker version, not a compatibility certification                         |
| status-badge.svg      | Locally authored M0 stage badge                                                                                        |

The PNG logo has a transparent background. No OpenTelemetry trademark or upstream OpenTelemetry logo is reproduced.

## Generation record

Tool: built-in image_gen.imagegen, 2026-12-10. No API key, inference integration or image dependency was added to the service.

Final prompt:

> Use case: logo-brand. Asset type: repository mascot logo for mcp-open-telemetry, part of the Cyan Mycelium MCP Broker family. Reference image: the existing mcp-cache mascot, use it as the style and character reference. Make one matching mascot for OpenTelemetry. Preserve the friendly panda's identity, full body front-facing pose, cyan/electric blue/navy pixel-art style, simple proportions, and readable silhouette. Replace the cache memory chip on the chest with a small glowing telemetry waveform. Replace the lightning bolt held in the hand with a small dark blue telemetry display showing three simple cyan signals: log bars, a metric sparkline, and connected trace spans. The display is small and integrated with the panda. Crisp pixel edges with the same restrained glow as the reference. Center the complete character with safe padding, square canvas, truly transparent background. No text, letters, labels, badge, watermark, extra characters or additional branding. Intended to remain recognizable at README icon size.

Saved project assets live under `docs/assets/`. The original generated output remains in the Codex generated_images directory.
