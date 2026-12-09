# Signed native frontend module for applications without a frontend image of their own (Spreadsheets and
# Presentations), built the same way as Documents' Web.Dockerfile from the pinned Node image.
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS build
ARG APP
WORKDIR /work/components/$APP
COPY components/$APP/package.json components/$APP/package-lock.json ./
RUN npm ci
COPY components/$APP .
COPY components/design-system/src ../design-system/src
RUN npm run build:native
FROM scratch
ARG APP
COPY --from=build /work/components/$APP/dist-native /dist
