# TriageForge container: build TypeScript in one stage, run plain Node in the next.
# The agents call Google Gemini, so a Gemini API key is required (free at
# https://aistudio.google.com/apikey). It is read from TRIAGEFORGE_GEMINI_API_KEY or
# GEMINI_API_KEY at run time: pass it with docker run -e GEMINI_API_KEY ... (or
# -e TRIAGEFORGE_GEMINI_API_KEY); on Render it is the GEMINI_API_KEY secret declared in
# render.yaml. It is never baked into the image. TRIAGEFORGE_MODEL is optional (default
# gemini-3.8-flash; second choice on HTTP 429: gemini-3.5-flash-lite). Without a key the
# server runs in setup mode: the page explains how to set it and POST /api/triage returns 503.

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# npm install (not npm ci) so the build still works if package-lock.json is
# out of sync with package.json; it resolves and installs what package.json asks for.
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
COPY package.json ./
COPY --from=build /app/dist ./dist
# Web UI and the bundled sample logs (GET /api/samples never serves expected.json).
COPY public ./public
COPY data/samples ./data/samples
# The two "Try a sample" bundles (a small project and its failing log each) for GET /api/try-samples/:name.
COPY data/try-samples ./data/try-samples
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","dist/serve.js"]
