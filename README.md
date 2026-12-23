# Tunnel Publish

Expose a local HTTP application over HTTPS using an outbound OpenTunnel connection. Tunnel Publish runs as a regular Docker Compose service alongside your frontend, backend, and infrastructure.

[Русская документация](README.ru.md) · [Releases](https://github.com/Lotargo/tunnel-publish/releases) · [Container image](https://github.com/Lotargo/tunnel-publish/pkgs/container/tunnel-publish)

- Public HTTPS address provided by OpenTunnel, with a persistent tunnel identity.
- Direct HTTP targets or integration with existing Nginx and Traefik reverse proxies.
- WebSocket, server-sent events (SSE), and parallel HTTP requests.
- Automatic transport reconnect and stable hostnames across container restarts.
- No application SDK, incoming host ports, Docker socket, or elevated container privileges required.

```mermaid
flowchart LR
    Client[HTTPS / WSS / SSE] --> Relay[OpenTunnel]
    subgraph Local[Your Docker Compose project]
        Relay -->|Encrypted tunnel| Publish[Tunnel Publish]
        Publish -->|HTTP or PROXY v2| Proxy[Nginx / Traefik]
        Proxy --> Front[Frontend]
        Proxy --> API[Backend]
        Publish -. Direct HTTP .-> API
        API --> Data[(Private infrastructure)]
        Publish --- State[(Identity volume)]
    end
```

## Quick start

The public container image is available for Linux amd64 and arm64.

```sh
docker pull ghcr.io/lotargo/tunnel-publish:0.1.0
```

Run a minimal HTTP application and publisher in one Compose project:

```sh
git clone https://github.com/Lotargo/tunnel-publish.git
cd tunnel-publish
docker compose -f examples/direct/compose.yaml up -d
docker compose -f examples/direct/compose.yaml exec tunnel-publish tunnel-publish status
```

Wait for `connected`, then open the HTTPS URL printed by `status`. Issuing the first certificate may take a few minutes. The demo exposes a page and a live JSON API.

## Add to an existing project

Include this service in your existing `compose.yaml`. The app in this example is an existing HTTP service named `backend`, listening on port 8080 in its container. Connect it to `publish-edge` while keeping the networks it already uses.

```yaml
services:
  tunnel-publish:
    image: ghcr.io/lotargo/tunnel-publish:0.1.0
    command: ["run", "--config", "/config/publish.yaml"]
    user: "1000:1000"
    init: true
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp:size=32m,mode=1777
      - /run/tunnel-publish:uid=1000,gid=1000,mode=0700
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    volumes:
      - ./publish.yaml:/config/publish.yaml:ro
      - tunnel-publish-state:/state
    networks: [publish-edge]
    healthcheck:
      test: ["CMD", "tunnel-publish", "health", "--ready"]
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 60s

networks:
  publish-edge: {}

volumes:
  tunnel-publish-state:
```

Create `publish.yaml` next to the Compose file:

```yaml
version: 1
profile: my-project
provider:
  type: opentunnel
  api: https://opentunnel.xyz
routes:
  demo:
    target: backend:8080
    proxyProtocol: none
```

Each route name maps to a public hostname. The target uses Docker's service DNS and the container's internal port. The target application must listen on an accessible container interface, such as `0.0.0.0`. Keep databases, caches, and management services on private networks. The publisher requires an outbound Internet connection.

Validate and start the project:

```sh
docker compose run --rm --no-deps tunnel-publish validate --config /config/publish.yaml
docker compose up -d
docker compose exec tunnel-publish tunnel-publish status
```

### Routing options

| Mode | Route target | Access policy |
|---|---|---|
| Direct | `backend:8080`, `proxyProtocol: none` | HTTP application |
| Nginx | `nginx:8080`, `proxyProtocol: v2` | Nginx locations, authentication, rate limiting |
| Traefik | `traefik:8080`, `proxyProtocol: v2` | Traefik routers and middleware |

#### Nginx

Run the [Nginx example](examples/nginx/) to publish a frontend, API, WebSocket and SSE services through one hostname. The data service stays on an internal network.

```sh
docker compose -p tunnel-publish-demo -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml up -d --build
docker compose -p tunnel-publish-demo -f examples/nginx/compose.yaml -f examples/nginx/compose.publish.yaml exec tunnel-publish tunnel-publish status
```

The [Compose overlay](examples/nginx/compose.publish.yaml) can be adapted to a project's existing Compose file. Copy [publication.conf](examples/nginx/publication.conf), set the actual upstream service names and ports, and adapt allowed paths. Its listener uses PROXY v2 on a dedicated network and checks the TCP peer and public hostname. Choose unique edge subnets when running multiple projects on one Docker host.

#### Traefik

The [Traefik example](examples/traefik/) uses the file provider with no Docker socket mount.

```sh
docker compose -f examples/traefik/compose.yaml up -d --build
docker compose -f examples/traefik/compose.yaml exec tunnel-publish tunnel-publish status
```

In [traefik-publication.yaml](examples/traefik/traefik-publication.yaml), replace both instances of `demo.replace-me.opentunnel.xyz` with the assigned hostname, then run:

```sh
docker compose -f examples/traefik/compose.yaml restart traefik
```

This config limits accepted HTTP hosts and routes, uses PROXY v2 trusted IPs on the dedicated edge interface, and removes application identity headers. The published endpoint uses HTTPS on the Internet and HTTP between the publisher and gateway.

See the [detailed integration guide in Russian](README.ru.md) for a complete Compose project including frontend, backend and Redis, example Nginx and Traefik configuration, and direct multi-route publication.

## Manage a publication

| Command | Purpose |
|---|---|
| `tunnel-publish validate --config FILE` | Validate the YAML locally |
| `tunnel-publish run --config FILE` | Run the outbound tunnel |
| `tunnel-publish status --json` | Inspect routes, URLs, connections and certificate |
| `tunnel-publish health --ready` | Exit successfully when transport is ready |
| `tunnel-publish revoke --config FILE` | Revoke the stored OpenTunnel registration |

The named state volume preserves the identity and hostname. Each project must have its own state volume and profile. Stop the publisher to suspend public access while keeping its identity:

```sh
docker compose stop tunnel-publish
```

To revoke the public address permanently, run the following in the relevant Compose project:

```sh
docker compose stop tunnel-publish
docker compose rm -f tunnel-publish
docker compose run --rm --no-deps tunnel-publish revoke --config /config/publish.yaml
```

Use the same Compose files and project name for each command. A new run after revocation creates a new registration.

## Security and verification

Public routes are reachable over the Internet. Applications or reverse proxies enforce authentication and authorization. Direct mode passes HTTP to the target, including client-supplied headers; treat those headers as untrusted. If you need access rules by path, trusted client IPs, or rate limits, use the Nginx or Traefik integration.

The runtime runs as UID 1000 with a protected identity volume and a local Unix control socket. A volume lock prevents simultaneous use of one identity. The image supports a read-only root filesystem when mounted as shown above.

The three publication modes were exercised over the public gateway from an independent Cloud Shell client. In each mode, eight delayed HTTP operations reached a concurrency of eight, six WebSocket clients completed text and binary echoes and Ping/Pong, and six SSE clients received all 72 events. HTTP, WebSocket and SSE clients reconnected after controlled publisher restarts and the public hostname remained stable.

See the [architecture](ARCHITECTURE.md) and [test results](docs/verification.md). The hosted gateway, local machine and network affect measured performance and availability.

## Develop locally

Requires Node.js 24 and Docker Compose v2.

```sh
npm ci
npm test
npm run validate:example
docker build -t tunnel-publish:local .
```

The examples accept the environment variable `TUNNEL_PUBLISH_IMAGE=tunnel-publish:local` for local image testing. Tagged releases build and publish multi-platform Docker images using GitHub Actions.

Tunnel Publish uses [OpenTunnel SDK](https://github.com/anomalyco/opentunnel) 0.7.0. Licensed under [AGPL-3.0-only](LICENSE).
