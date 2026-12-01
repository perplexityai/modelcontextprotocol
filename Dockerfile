FROM node:22.12-alpine AS builder

WORKDIR /app

COPY package*.json ./
COPY tsconfig.json ./

RUN --mount=type=cache,target=/root/.npm npm install --ignore-scripts

COPY src/ ./src/

RUN npm run build

FROM node:22-alpine AS release

WORKDIR /app

COPY --from=builder /app/dist /app/dist
COPY --from=builder /app/package.json /app/package.json
COPY --from=builder /app/package-lock.json /app/package-lock.json

ENV NODE_ENV=production
# Published ports cannot reach a loopback-only listener inside the container.
ENV BIND_ADDRESS=0.0.0.0

RUN npm ci --ignore-scripts --omit-dev

EXPOSE 8080

ENTRYPOINT ["node", "dist/http.js"]
