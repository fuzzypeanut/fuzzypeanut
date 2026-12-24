ARG FP_GATEWAY_IMAGE
FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS web
WORKDIR /work/components/shell
COPY components/shell/package.json components/shell/package-lock.json ./
RUN npm ci && ln -s shell/node_modules ../node_modules
COPY contracts/settings/core-appearance-v1.json /work/contracts/settings/
COPY components/shell/ ./
COPY components/design-system ../design-system/
COPY components/sdk-typescript ../sdk-typescript/
RUN npm run check && npm test && npm run build

FROM ${FP_GATEWAY_IMAGE}
COPY --from=web /work/components/shell/dist /usr/share/fuzzypeanut/shell
ENV FP_SHELL_DIST=/usr/share/fuzzypeanut/shell
