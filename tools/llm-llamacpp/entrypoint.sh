#!/bin/sh
# OPENLLM_MODEL keeps its name so existing .env files and the dashboard agree.
# It is a HuggingFace GGUF repo ("user/repo" or "user/repo:quant") or the path
# of a .gguf file inside the container. Other LLAMA_ARG_* variables pass through.
set -e

if [ -z "$OPENLLM_MODEL" ]; then
  echo "OPENLLM_MODEL is not set." >&2
  echo "Set it to a HuggingFace GGUF repo (e.g. bartowski/SmolLM2-135M-Instruct-GGUF:Q4_K_M) and restart." >&2
  exit 1
fi

case "$OPENLLM_MODEL" in
  /*) source_flag="-m" ;;
  *) source_flag="-hf" ;;
esac

exec /app/llama-server "$source_flag" "$OPENLLM_MODEL" --alias "$OPENLLM_MODEL" \
  --host 0.0.0.0 --port "${PORT:-3000}" --n-gpu-layers 0
