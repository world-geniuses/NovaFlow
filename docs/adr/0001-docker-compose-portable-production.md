# Use Docker Compose for portable production

We will run Gateway and Control Plane in production with Docker Compose so the same deployment model works on macOS, Linux, and Windows. Deployment, upgrade, backup, and restore operations are implemented as Node.js scripts instead of Bash-only tooling. Persistent state uses named volumes rather than source-tree bind mounts, and the initialization script may install Docker automatically on Linux while providing installation guidance on macOS and Windows.

## Considered Options

- **Systemd + Bash on Linux**: rejected because the production requirement explicitly includes macOS and Windows.
- **Kubernetes**: rejected as excessive for a single-node internal system.
- **Source-tree bind mounts**: rejected because runtime data should not depend on repository paths or host-specific permissions.
