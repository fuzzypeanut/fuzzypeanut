FROM mcr.microsoft.com/playwright@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
WORKDIR /fixture-test
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tests/lifecycle.mjs tests/lifecycle-test.mjs ./
RUN node lifecycle-test.mjs
COPY tests/browser.mjs ./
ENTRYPOINT ["node","browser.mjs"]
