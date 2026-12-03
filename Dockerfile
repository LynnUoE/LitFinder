# Build the React frontend
FROM node:22-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/opt/huggingface

WORKDIR /app

# CPU-only PyTorch first: the default Linux wheel bundles CUDA libraries (several GB)
RUN pip install torch --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install -r requirements.txt gunicorn

# Bake the default reranker into the image so containers start without downloading it
RUN python -c "from sentence_transformers import CrossEncoder; CrossEncoder('cross-encoder/ms-marco-MiniLM-L-6-v2')"
# The model is in the image, so don't contact Hugging Face at startup.
# Set HF_HUB_OFFLINE=0 when switching RERANKER to a model that isn't baked in.
ENV HF_HUB_OFFLINE=1

# The backend, with its database migrations (alembic.ini and migrations/), which the app
# applies when it starts
COPY backend/ backend/
# Flask serves the built app from web/dist (STATIC_FOLDER's default, relative to backend/)
COPY --from=web /web/dist web/dist
# Fail the build, not the first page load, if the frontend build is missing
RUN test -f web/dist/index.html

RUN useradd --create-home litfinder && chown -R litfinder /opt/huggingface
USER litfinder

EXPOSE 5001 8000
# Secrets and settings come from the environment (see docker-compose.yml), never the image.
# One process, because the usage limits are kept in memory. Each agent search holds a thread
# for its whole run (at most 6 at once), so 16 threads leave room for everything else, and
# a deploy gives running searches 30 s to finish.
CMD ["gunicorn", "--chdir", "backend", "--threads", "16", "--timeout", "180", "--graceful-timeout", "30", "--bind", "0.0.0.0:5001", "wsgi:app"]
