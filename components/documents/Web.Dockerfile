FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS build
WORKDIR /work/components/documents
COPY components/documents/package.json components/documents/package-lock.json ./
RUN npm ci && ln -s documents/node_modules ../node_modules
COPY components/documents/src src
COPY components/design-system/src ../design-system/src
COPY components/documents/vite.native.config.ts components/documents/svelte.config.js components/documents/tsconfig.json ./
RUN node node_modules/vite/bin/vite.js build --config vite.native.config.ts

FROM scratch
COPY --from=build /work/components/documents/dist-native /dist
