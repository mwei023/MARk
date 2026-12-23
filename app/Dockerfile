FROM node:22-alpine

WORKDIR /usr/src/app

RUN apk add --no-cache python3 make g++ alsa-lib-dev

COPY package.json ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src

ENV NODE_ENV=production
EXPOSE 3001

CMD ["npm", "run", "dev"]
