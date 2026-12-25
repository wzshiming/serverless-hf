// Requests are counted by IPv4 address, or by IPv6 /64 network as a single client usually has a whole one.
export function clientKey(ip: string): string {
  if (!ip.includes(":")) {
    return ip;
  }

  const [head, tail] = ip.toLowerCase().split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const tailGroups = tail === "" ? [] : tail.split(":");
    groups.push(...Array(Math.max(0, 8 - groups.length - tailGroups.length)).fill("0"), ...tailGroups);
  }

  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}

export async function isLimited(request: Request, limiter?: RateLimit): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!limiter || !ip) {
    return false;
  }
  const { success } = await limiter.limit({ key: clientKey(ip) });
  return !success;
}
