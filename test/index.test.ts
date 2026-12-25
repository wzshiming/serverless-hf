import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import worker, { repository, type Env } from "../src/index";

const HOST = "https://hf.example.com";
const HUB = "https://huggingface.co";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const CDN = "https://cdn.example/file?Signature=1";

let requests: Request[];
let repos: Record<string, { private: boolean; gated: boolean | string }>;
let answer: (request: Request) => Response;
let prefix = 0;
let repo: string;

beforeEach(() => {
  // The cache is kept between tests
  repo = `owner/model-${prefix++}`;
  requests = [];
  repos = { [repo]: { private: false, gated: false } };
  answer = () => new Response("{}", { headers: { ETag: '"1"' } });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as string, init);
    const url = new URL(request.url);
    if (url.searchParams.has("expand[]")) {
      const info = repos[url.pathname.replace(/^\/api\/\w+\//, "")];
      return info ? Response.json(info) : new Response(null, { status: 401 });
    }
    requests.push(request);
    return answer(request);
  });
});
afterEach(() => vi.restoreAllMocks());

async function send(path: string, init: RequestInit = {}, options: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(HOST + path, { redirect: "manual", ...init }), options, ctx);
  const body = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, headers: response.headers, body };
}

test("the client is sent to the CDN, and is told what it needs to know about the file", async () => {
  answer = () =>
    new Response(null, {
      status: 302,
      headers: {
        "Location": CDN,
        "X-Repo-Commit": COMMIT,
        "X-Linked-Size": "100",
        "X-Linked-ETag": '"abc"',
        "X-Xet-Hash": "xyz",
        "Link": `<${HUB}/api/models/a/b/xet-read-token/${COMMIT}>; rel="xet-auth", <https://cas.example/x>; rel="r"`,
        "Set-Cookie": "a=b",
        "RateLimit": '"resolvers";r=1;t=1',
      },
    });
  for (const cache of ["MISS", "HIT"]) {
    const { status, headers } = await send(`/${repo}/resolve/main/model.safetensors`, { method: "HEAD" });
    expect(status).toBe(302);
    expect(Object.fromEntries(headers)).toMatchObject({
      "location": CDN,
      "x-repo-commit": COMMIT,
      "x-linked-size": "100",
      "x-linked-etag": '"abc"',
      "x-xet-hash": "xyz",
      "link": `<${HOST}/api/models/a/b/xet-read-token/${COMMIT}>; rel="xet-auth", <https://cas.example/x>; rel="r"`,
      "x-cache": cache,
    });
    expect(headers.get("Set-Cookie") ?? headers.get("RateLimit")).toBeNull();
    expect(headers.get("X-HF-Warning")).toContain(`HF_ENDPOINT=${HOST}`);
  }
  expect(requests).toHaveLength(1);
  // The address may be signed for the method
  expect((await send(`/${repo}/resolve/main/model.safetensors`)).headers.get("X-Cache")).toBe("MISS");
});

test("redirects within Hugging Face stay in the mirror", async () => {
  for (const [location, expected] of [
    [`${HUB}/new/name/resolve/main/a`, `${HOST}/new/name/resolve/main/a`],
    ["/api/resolve-cache/models/a/b/c/d", "/api/resolve-cache/models/a/b/c/d"],
    ["https://huggingface.co.evil.example/", "https://huggingface.co.evil.example/"],
  ]) {
    answer = () => new Response(null, { status: 307, headers: { Location: location } });
    expect((await send(`/${repo}/resolve/main/${expected.length}`)).headers.get("Location")).toBe(expected);
  }
});

test("small files and the API are cached by their whole address", async () => {
  answer = (request) =>
    new Response(new URL(request.url).search || "none", { headers: { "Content-Type": "text/plain" } });
  const path = `/api/models/${repo}/tree/main`;
  for (const [query, cache] of [
    ["", "MISS"],
    ["?cursor=1", "MISS"],
    ["", "HIT"],
    ["?cursor=1", "HIT"],
  ]) {
    const { body, headers } = await send(path + query);
    expect([body, headers.get("X-Cache")]).toEqual([query || "none", cache]);
  }
  // A part isn't the whole
  answer = () => new Response("n", { status: 206, headers: { "Content-Range": "bytes 0-0/4" } });
  expect(await send(path, { headers: { Range: "bytes=0-0" } })).toMatchObject({ status: 206, body: "n" });
  expect((await send(path)).body).toBe("none");
});

test("what expires or failed isn't cached", async () => {
  for (const [path, status] of [
    [`/api/models/${repo}/xet-read-token/${COMMIT}`, 200],
    [`/${repo}/resolve/main/a`, 429],
    [`/${repo}/resolve/main/b`, 500],
  ] as const) {
    answer = () => new Response("x", { status, headers: { "X-Xet-Access-Token": "t", "RateLimit": '"api";r=0;t=9' } });
    for (let i = 0; i < 2; i++) {
      const { headers } = await send(path);
      expect([headers.get("X-Cache"), headers.get("RateLimit")]).toEqual([
        "MISS",
        status === 429 ? '"api";r=0;t=9' : null,
      ]);
    }
  }
});

test("the token is only used for repositories that everyone can read", async () => {
  repos["me/private"] = { private: true, gated: false };
  repos["meta/gated"] = { private: false, gated: "manual" };
  const authorization = async (path: string, options: Partial<Env> = {}) => {
    requests = [];
    await send(
      `${path}?${prefix++}`,
      { headers: { Authorization: "Bearer client", Cookie: "a=b" } },
      { HF_TOKEN: "secret", ...options },
    );
    expect(requests[0].headers.get("Cookie")).toBeNull();
    return requests[0].headers.get("Authorization");
  };

  for (const path of [
    `/${repo}/resolve/main/a`,
    `/api/models/${repo}`,
    `/api/models/${repo}/tree/main`,
    `/api/resolve-cache/models/${repo}/${COMMIT}/a`,
  ]) {
    expect(await authorization(path), path).toBe("Bearer secret");
    expect(await authorization(path, { HF_TOKEN: undefined }), path).toBeNull();
  }
  for (const path of [
    "/me/private/resolve/main/a",
    "/api/models/me/private/xet-read-token/main",
    "/meta/gated/resolve/main/a",
    "/not/found/resolve/main/a",
    // These would have what only the owner of the token can see
    "/api/models",
    "/api/whoami-v2",
    `/api/models/${repo}/user-access-request/pending`,
    `/api/models/${repo}/settings`,
  ]) {
    expect(await authorization(path), path).toBeNull();
  }
  expect(await authorization("/meta/gated/resolve/main/a", { ALLOW_GATED: true })).toBe("Bearer secret");
  expect(await authorization("/me/private/resolve/main/a", { ALLOW_GATED: true })).toBeNull();
});

test("the repository of each address", () => {
  for (const [path, expected] of [
    ["/gpt2/resolve/main/a", "models/gpt2"],
    ["/a/b/raw/main/c/d", "models/a/b"],
    ["/datasets/a/b/resolve/main/c", "datasets/a/b"],
    ["/api/models/gpt2", "models/gpt2"],
    ["/api/models/gpt2/tree/main", "models/gpt2"],
    ["/api/models/gpt2/refs", "models/gpt2"],
    ["/api/datasets/a/b/revision/refs%2Fpr%2F1", "datasets/a/b"],
    ["/api/spaces/a/b/paths-info/main", "spaces/a/b"],
    ["/api/models/a/b/discussions", undefined],
    ["/api/models/", undefined],
    ["/a/b", undefined],
    ["/a/b/tree/main", undefined],
  ]) {
    expect(repository(path!), path).toBe(expected);
  }
});

test("only downloads", async () => {
  for (const path of ["/", "/login?next=/", "/models", `/${repo}`, `/${repo}/tree/main`, `/${repo}/blob/main/a.json`]) {
    const { status, headers } = await send(path);
    expect([status, headers.get("Location")], path).toEqual([403, null]);
  }
  for (const path of [`/${repo}/info/refs?service=git-upload-pack`, `/datasets/${repo}/info/refs`]) {
    expect((await send(path)).headers.get("Location"), path).toBe(HUB + path);
  }
  expect(requests).toEqual([]);
  expect((await send("/api/repos/create", { method: "POST" })).status).toBe(405);
  expect((await send(`/api/models/${repo}`, { method: "DELETE" })).status).toBe(405);
  expect(requests).toHaveLength(0);

  answer = () => Response.json([]);
  const init = { method: "POST", body: "paths=a", headers: { "Content-Type": "application/x-www-form-urlencoded" } };
  expect((await send(`/api/models/${repo}/paths-info/main`, init)).status).toBe(200);
  expect(await requests[0].text()).toBe("paths=a");

  const RATE_LIMITER = { limit: async () => ({ success: false }) } as RateLimit;
  expect(
    (await send(`/api/models/${repo}`, { headers: { "CF-Connecting-IP": "192.0.2.1" } }, { RATE_LIMITER })).status,
  ).toBe(429);
});
