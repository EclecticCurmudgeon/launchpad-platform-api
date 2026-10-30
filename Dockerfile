# launchpad-platform-api image (built by .github/workflows/build-deploy.yml,
# deployed from launchpad-gitops/platform/platform-api/).

# --- build: install everything, compile TypeScript, then drop dev deps ---
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- runtime: compiled JS + production deps only, non-root ---
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
