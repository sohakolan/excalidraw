FROM --platform=${BUILDPLATFORM} node:24@sha256:8530f76a96d88820d288761f022e318970dda93d01536919fbc16076b7983e63 AS build

WORKDIR /opt/node_app

COPY . .

# do not ignore optional dependencies:
# Error: Cannot find module @rollup/rollup-linux-x64-gnu
RUN --mount=type=cache,target=/root/.cache/yarn \
    npm_config_target_arch=${TARGETARCH} yarn --frozen-lockfile --network-timeout 600000

ARG NODE_ENV=production

RUN npm_config_target_arch=${TARGETARCH} yarn build:app:docker

FROM node:24-alpine

WORKDIR /app

COPY --from=build /opt/node_app/excalidraw-app/build ./build
COPY server/server.mjs ./server.mjs

# drawings are stored here: mount a volume on it
RUN mkdir /data && chown node:node /data
VOLUME /data

ENV PORT=8080 DATA_DIR=/data
USER node
EXPOSE 8080

HEALTHCHECK CMD wget -q -O /dev/null http://localhost:8080 || exit 1
CMD ["node", "server.mjs"]
