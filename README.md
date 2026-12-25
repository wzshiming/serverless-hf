# serverless-hf

A mirror of the Hugging Face Hub on Cloudflare Workers, for its clients to use as `HF_ENDPOINT`:

```bash
HF_ENDPOINT=https://hf.example.com hf download Qwen/Qwen3-0.6B
```

- It only answers where the files are, and the client downloads them from the CDN of Hugging Face. So nothing is stored, and
  the bandwidth isn't yours.
- Models, datasets and spaces work, with `hf`, `huggingface_hub` and what uses it, or `curl -L`.
- Answers are cached for 10 minutes, or 30 if they are for a commit.
- Pages redirect to huggingface.co, as its login must not be on another domain.

## Setup

Copy `wrangler.example.jsonc` to `wrangler.jsonc`, which git ignores, change the domain, then:

```bash
pnpm install
pnpm run deploy
```

To deploy from a repository with Workers Builds without having your domain in it, put the content of `wrangler.jsonc` in a
build variable, `WRANGLER_CONFIG`, and use this deploy command:

```bash
printf "%s" "$WRANGLER_CONFIG" > wrangler.jsonc && npx wrangler deploy --minify
```

### Token

Without a token, the requests count for the limits that Hugging Face has for the addresses of Cloudflare, which others use
too. With one, they count for your account:

```bash
npx wrangler secret put HF_TOKEN
```

Anyone who can reach the mirror uses your token, so:

- It's only sent for downloads of public repositories. Private ones are answered as if they didn't exist.
- Gated ones need `ALLOW_GATED`, which lets **everyone** download those that you have access to. Check their terms first.
- A fine-grained token without any permission is enough for the limits, and the safest.

The tokens of the clients are ignored.
