# ghcr.io/ikelene/ember-caddy: Caddy with ember-server's Caddyfile in it, so people on the published images get changes to it
# with `docker compose pull` too. Built from the repo root: docker build -f docker/caddy/Dockerfile .
FROM caddy:2
COPY Caddyfile /etc/caddy/Caddyfile
