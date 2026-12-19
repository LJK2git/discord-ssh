FROM node:22-bookworm-slim

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.18.0 --activate

# Basic shell utilities used by commands run through Discord.
# Add whatever else you need (e.g. git, nano, python3) here.
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates curl openssh-client procps \
    && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --no-frozen-lockfile

COPY . .

CMD ["pnpm", "start"]
