FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48
WORKDIR /pilot
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends coturn
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG MORTALOS_SOURCE_COMMIT
RUN node scripts/build-lab.mjs && mkdir /proof && chown pwuser:pwuser /proof
USER pwuser
