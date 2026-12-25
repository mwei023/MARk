FROM node:22-alpine

WORKDIR /usr/src/app

RUN apk add --no-cache python3 make g++ git alsa-lib-dev

COPY package.json ./
COPY package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY Scripts ./Scripts

# The host checkout is mounted read-only at /workspace with host ownership.
RUN git config --global --add safe.directory /workspace

ENV NODE_ENV=production
EXPOSE 3001

CMD ["npm", "run", "dev"]
