# launchpad-platform-api image (built by .github/workflows/build-deploy.yml,
# deployed from launchpad-gitops/platform/platform-api/).

# --- portal: React + Vite build, served by the API at /portal ---
FROM node:26-alpine AS portal
WORKDIR /portal
COPY portal/package.json portal/package-lock.json ./
RUN npm ci
COPY portal/ ./
RUN npm run build

# --- build: install everything, compile TypeScript, then drop dev deps ---
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- runtime: compiled JS + production deps only, non-root ---
FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=portal /portal/dist ./portal/dist
# Numeric UID (the image's "node" user), not the name: the pod sets
# runAsNonRoot, and the kubelet can only verify that against a numeric user
# ("image has non-numeric user (node), cannot verify user is non-root").
USER 1000:1000
EXPOSE 3000
CMD ["node", "dist/index.js"]
