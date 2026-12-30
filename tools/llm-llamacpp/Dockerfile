# llama.cpp server, CPU build. Serves the custom-model endpoint (OpenAI-compatible).
FROM ghcr.io/ggml-org/llama.cpp@sha256:f4f011fbe563d864a1cac994d9f12962c58ce6b2cc62eaf75da758a85e2fb6b2

COPY entrypoint.sh /entrypoint.sh
# uid 1000, the same as the other images, so volume-init can hand over volumes.
RUN chmod +x /entrypoint.sh && mkdir -p /models && chown 1000:1000 /models

ENV PORT=3000 LLAMA_CACHE=/models

EXPOSE 3000

# /health answers 503 until the model has loaded.
HEALTHCHECK --interval=30s --timeout=5s --start-period=600s --retries=3 \
    CMD curl -fsS "http://localhost:${PORT}/health" || exit 1

USER 1000:1000
ENTRYPOINT ["/entrypoint.sh"]
