FROM python:3.11-slim

WORKDIR /app

RUN pip install --no-cache-dir openllm

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# uid 1000, the same as the other images, so volume-init can hand over volumes.
RUN useradd --create-home --uid 1000 app && mkdir -p /home/app/.cache && chown app:app /home/app/.cache

EXPOSE 3000

ENV PORT=3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:${PORT}/readyz')" || exit 1

USER app
ENTRYPOINT ["/entrypoint.sh"]
