FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-venv \
    ffmpeg \
    curl \
    git \
    unzip \
    procps \
    ca-certificates \
    libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# Install the matching BgUtils PO Token generator for YouTube only.
RUN git clone --depth 1 --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil-ytdlp-pot-provider \
    && cd /opt/bgutil-ytdlp-pot-provider/server \
    && npm ci \
    && npx tsc

COPY package*.json ./

RUN npm install --legacy-peer-deps

COPY requirements.txt ./

RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"

# Install the Chromium runtime used by Scrapling's browser recovery path.
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt \
    && python -c "from scrapling.fetchers import StealthyFetcher; print('StealthyFetcher import OK')" \
    && patchright install --with-deps chromium

COPY . .

RUN npm run build

ENV YTDLP_POT_PROVIDER_HOME=/opt/bgutil-ytdlp-pot-provider/server
ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["sh", "-c", "node /opt/bgutil-ytdlp-pot-provider/server/build/main.js --port 4416 & exec npm start"]
