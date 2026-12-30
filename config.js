// Model files are fetched at runtime (they are too large for Cloudflare
// Pages' 25 MiB per-file limit) and cached in the browser after first use.
// Point MODEL_BASE at your own mirror if this copy ever disappears; the
// folder must contain the same file names:
//   neutts-backbone-q8_0.gguf, neutts-decoder-q8_0.gguf,
//   neutts-voice-encoder-q8_0.gguf, zh_g2p.bin.gz, voices/<id>.mtv
export const MODEL_BASE =
  'https://huggingface.co/brevitech/neutts-mini-1-web/resolve/main/';
export const CACHE_NAME = 'neutts-models-v1';
