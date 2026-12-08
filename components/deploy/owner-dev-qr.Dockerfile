FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
WORKDIR /qr
COPY components/shell/package.json components/shell/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY components/deploy/owner-dev-qr.cjs ./
ENTRYPOINT ["node", "/qr/owner-dev-qr.cjs"]
