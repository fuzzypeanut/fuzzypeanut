FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS build
WORKDIR /src/components/contacts-starter
COPY components/contacts-starter/package*.json ./
RUN npm ci && ln -s contacts-starter/node_modules ../node_modules
COPY components/design-system ../design-system
COPY components/contacts-starter/web web
RUN npm run build

FROM scratch
COPY --from=build /src/components/contacts-starter/dist /dist
