# Obscurify.ai MCP server. Default: stdio. For Streamable HTTP: docker run -p 3000:3000 IMAGE --http --host 0.0.0.0
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY vendor ./vendor
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/vendor ./vendor
USER node
ENTRYPOINT ["node", "dist/index.js"]
