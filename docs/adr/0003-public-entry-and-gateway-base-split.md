# Separate public entries and keep legacy ports during cutover

Caddy terminates HTTPS and exposes Control Plane and Gateway through separate hostnames. Control Plane exposes its API because the Agent Plugin calls admin routes from the DSH host process with server-validated tokens; Gateway exposes only `/v1` and health endpoints publicly. To avoid giving enrolled devices an internal service address, the Control Plane distinguishes `GATEWAY_BASE` for internal Container-to-Container traffic from `GATEWAY_PUBLIC_BASE` for provider configuration sent to devices. Legacy HTTP ports `3400` and `3420` remain available through Caddy until all devices have migrated.

## Considered Options

- **Expose only `/api/agent/*` on Control Plane**: rejected because it would break the Agent Plugin's admin-facing Team Settings page.
- **Expose Gateway admin APIs publicly**: rejected because Control Plane can reach them over the internal Docker network.
- **Immediate hard cutover to HTTPS-only hostnames**: rejected because existing enrolled devices would lose service before they are migrated.
