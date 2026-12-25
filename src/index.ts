import { isLimited } from "./rate-limit";

// A mirror of the Hugging Face Hub, for its clients to use as HF_ENDPOINT. It only answers where the files are:
// the client downloads them from the CDN of Hugging Face, so they don't go through here nor are stored.

export interface Env {
  // A secret. It's only used for public repositories, unless ALLOW_GATED is set
  HF_TOKEN?: string;
  // Let everyone download the gated repositories that HF_TOKEN has access to
  ALLOW_GATED?: boolean;
  RATE_LIMITER?: RateLimit;
}

const UPSTREAM = "https://huggingface.co";
const MAX_CACHED_SIZE = 10 * 1024 ** 2;
const COMMIT = /\/[0-9a-f]{40}(?:\/|$)/;

const FORWARDED = [
  "Accept-Ranges",
  "Content-Disposition",
  "Content-Length",
  "Content-Range",
  "Content-Type",
  "ETag",
  "Last-Modified",
  "Link",
  "Location",
  "Retry-After",
  "X-Error-Code",
  "X-Error-Message",
  "X-Linked-ETag",
  "X-Linked-Size",
  "X-Repo-Commit",
  "X-Total-Count",
  "X-Xet-Access-Token",
  "X-Xet-Cas-Url",
  "X-Xet-Hash",
  "X-Xet-Refresh-Route",
  "X-Xet-Token-Expiration",
];

const ID = "[\\w.-]+(?:/[\\w.-]+)?";
const FILE = new RegExp(`^/(?:(datasets|spaces)/)?(${ID})/(?:resolve|raw)/.`);
const CACHED_FILE = new RegExp(`^/api/resolve-cache/(models|datasets|spaces)/(${ID})/[0-9a-f]{40}/.`);
const GIT = new RegExp(`^/(?:(?:datasets|spaces)/)?${ID}/info/refs$`);
// Only what is needed to download. Others, such as who asked for access to a repository, are for its owner
const API = new RegExp(
  `^/api/(models|datasets|spaces)/(${ID}?)(?:/(?:revision|tree|treesize|paths-info|commits|refs|xet-read-token|parquet)(?:/.*)?)?$`,
);

export function repository(path: string): string | undefined {
  const file = path.match(FILE);
  if (file) {
    return `${file[1] ?? "models"}/${file[2]}`;
  }
  const match = path.match(CACHED_FILE) ?? path.match(API);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

const cacheUrl = (kind: string, key: string) => `https://huggingface.invalid/${kind}/${encodeURIComponent(key)}`;

// The token is of the owner of this server, and anyone can use the server. So it's only used for repositories that
// everyone can read, where all it changes is the rate limit. The others get the answer for someone without a token.
async function canUseToken(repo: string, env: Env): Promise<boolean> {
  const url = cacheUrl(env.ALLOW_GATED ? "public-or-gated" : "public", repo);
  const cached = await caches.default.match(url);
  if (cached) {
    return (await cached.text()) === "yes";
  }

  const response = await fetch(`${UPSTREAM}/api/${repo}?expand[]=private&expand[]=gated`, {
    redirect: "manual",
    headers: { "Authorization": `Bearer ${env.HF_TOKEN}`, "User-Agent": "serverless-hf" },
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    console.warn(`Not using the token for ${repo}: status ${response.status}`);
    return false;
  }
  const info = await response.json<{ private?: boolean; gated?: boolean | string }>();
  const allowed = info.private === false && (!info.gated || env.ALLOW_GATED === true);
  await caches.default.put(url, new Response(allowed ? "yes" : "no", { headers: { "Cache-Control": "max-age=600" } }));
  return allowed;
}

// In seconds. What a branch has can change, what a commit has can't, but the addresses of the CDN expire in an hour.
function ttl(path: string, status: number): number {
  if (path.includes("/xet-read-token/")) {
    return 0;
  }
  if (status === 404) {
    return 60;
  }
  if (status === 200 || (status >= 300 && status < 400 && status !== 304)) {
    return COMMIT.test(path) ? 1800 : 600;
  }
  return 0;
}

interface Answer {
  status: number;
  headers: Record<string, string>;
}

function respond(request: Request, { status, headers }: Answer, body: BodyInit | null, cache: "HIT" | "MISS") {
  const { origin } = new URL(request.url);
  const result = new Headers(headers);
  for (const name of ["Location", "Link", "X-Xet-Refresh-Route"]) {
    const value = result.get(name);
    if (value !== null) {
      result.set(name, value.replaceAll(/https:\/\/(?:huggingface\.co|hf\.co)(?=[/?#>]|$)/g, origin));
    }
  }
  result.set("Cache-Control", "no-cache, no-transform");
  // Files are never a page of this domain
  result.set("Content-Security-Policy", "sandbox; default-src 'none'");
  result.set("X-Content-Type-Options", "nosniff");
  result.set("X-Cache", cache);
  // The clients of Hugging Face show it once
  result.set("X-HF-Warning", `mirror; > HF_ENDPOINT=${origin}`);
  return new Response(request.method === "HEAD" || status === 304 ? null : body, { status, headers: result });
}

async function mirror(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const repo = repository(path);
  // The only read that is a POST
  const isPost = request.method === "POST" && repo !== undefined && path.includes("/paths-info/");
  if (request.method !== "GET" && request.method !== "HEAD" && !isPost) {
    return new Response("Only downloads are supported\n", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!repo && !path.startsWith("/api/")) {
    if (GIT.test(path)) {
      // git uses the address it's redirected to for the rest
      return Response.redirect(UPSTREAM + path + url.search, 302);
    }
    return new Response("Only files can be downloaded, not pages. The address of a file has /resolve/ in it\n", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const range = request.headers.get("Range");
  const key = cacheUrl(request.method, path + url.search);
  if (!isPost) {
    const cached = await caches.default.match(key);
    const answer = cached && (JSON.parse(cached.headers.get("X-Answer")!) as Answer);
    if (answer && !(range && answer.status === 200)) {
      return respond(request, answer, cached.body, "HIT");
    }
    await cached?.body?.cancel();
  }

  // Compressed responses would have another length
  const headers = new Headers({ "Accept-Encoding": "identity" });
  for (const name of ["Accept", "Content-Type", "Range", "User-Agent"]) {
    const value = request.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  let response;
  try {
    if (env.HF_TOKEN && repo && (await canUseToken(repo, env))) {
      headers.set("Authorization", `Bearer ${env.HF_TOKEN}`);
    }
    response = await fetch(UPSTREAM + path + url.search, {
      method: request.method,
      redirect: "manual",
      headers,
      body: isPost ? await request.arrayBuffer() : undefined,
    });
  } catch (err) {
    console.error(`Can't request ${path}: ${err}`);
    return new Response("Can't reach huggingface.co\n", { status: 502 });
  }

  const answer: Answer = { status: response.status, headers: {} };
  // When to retry, but not how much is left of the limit of the token
  for (const name of response.status === 429 ? [...FORWARDED, "RateLimit"] : FORWARDED) {
    const value = response.headers.get(name);
    if (value !== null) {
      answer.headers[name] = value;
    }
  }

  const seconds = isPost ? 0 : ttl(path, response.status);
  const size = request.method === "HEAD" ? 0 : Number(response.headers.get("Content-Length") ?? 0);
  if (seconds > 0 && size <= MAX_CACHED_SIZE) {
    const stored = new Response(response.clone().body, {
      headers: { "Cache-Control": `max-age=${seconds}`, "X-Answer": JSON.stringify(answer) },
    });
    ctx.waitUntil(caches.default.put(key, stored).catch((err) => console.warn(`Can't cache ${path}: ${err}`)));
  }
  return respond(request, answer, response.body, "MISS");
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (await isLimited(request, env.RATE_LIMITER)) {
      return new Response("Too many requests, try again in a minute\n", {
        status: 429,
        headers: { "Retry-After": "60", "RateLimit": '"mirror";r=0;t=60' },
      });
    }
    return mirror(request, env, ctx);
  },
};
