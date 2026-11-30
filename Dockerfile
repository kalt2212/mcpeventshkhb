# homebridge-events-mcp as a container, for homes where Homebridge itself runs in Docker.
#
#   docker build -t homebridge-events-mcp .
#   docker run --rm -v homebridge-events:/data -e HOMEBRIDGE_PASSWORD='<password>' homebridge-events-mcp \
#     init --for openclaw --dir /data --homebridge-url http://<homebridge-host>:8581
#   docker run -d --name homebridge-events --restart unless-stopped -p 127.0.0.1:8765:8765 \
#     -e TZ=Europe/Madrid -v homebridge-events:/data homebridge-events-mcp
#
# "homebridge-events" is a named volume, which the image's non-root user can write. A folder of the
# host mounted there instead must be writable by uid 1000.
#
# See examples/docker-compose.yml for the same thing as a compose service.
#
# The base image is pinned to a digest so that a re-tagged node:22-alpine cannot change what is built.
# The digest is the one Docker Hub lists for node:22-alpine (multi-architecture index, last pushed 2026-11-11).
# To update: look up the new digest for node:22-alpine and change it here.
ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Scripts are skipped: the only one needed is the build, run below once the sources are there.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json LICENSE README.md ./
RUN chmod +x /app/dist/cli.js \
 && ln -s /app/dist/cli.js /usr/local/bin/homebridge-events-mcp \
 && mkdir /data && chown node:node /data
# The configuration that `init --dir /data` writes, and the watches agents create, live here.
VOLUME /data
USER node
EXPOSE 8765
ENTRYPOINT ["homebridge-events-mcp"]
# Inside a container the server must listen on every interface to be reachable through the published port.
CMD ["--http", "--host", "0.0.0.0", "--env-file", "/data/server.env", "--config", "/data/agents.json", "--state", "/data/state.json"]
