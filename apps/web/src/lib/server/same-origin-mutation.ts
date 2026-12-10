export function isSameOriginMutationRequest(request: Request): boolean {
  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }

  if (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:") {
    return false;
  }

  const requestOrigin = getRequestOrigin(request, requestUrl);
  if (requestOrigin === null) return false;

  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite !== undefined && fetchSite !== "same-origin") return false;

  const origin = request.headers.get("origin");
  if (origin !== null) {
    if (origin === "null") return false;

    try {
      const originUrl = new URL(origin);
      if (
        originUrl.username !== "" ||
        originUrl.password !== "" ||
        originUrl.pathname !== "/" ||
        originUrl.search !== "" ||
        originUrl.hash !== ""
      ) {
        return false;
      }

      return originUrl.origin === requestOrigin;
    } catch {
      return false;
    }
  }

  // Fetch Metadata is present in current browsers. Requiring it when Origin is
  // absent keeps these browser-triggered mutations closed in legacy clients.
  return fetchSite === "same-origin";
}

function getRequestOrigin(request: Request, requestUrl: URL): string | null {
  const host = request.headers.get("host");

  // Synthetic Requests may not have a Host header. Preserve their prior behavior
  // by using the request URL, while real requests use the browser-supplied Host.
  if (host === null) return requestUrl.origin;

  // Host is an authority, not a URL. Reject delimiters, whitespace, encoded
  // authorities, and empty ports before parsing it against the request protocol.
  if (!host || /[\s/?#\\,@%]/u.test(host) || host.endsWith(":")) return null;

  try {
    const hostUrl = new URL(`${requestUrl.protocol}//${host}`);
    if (
      hostUrl.protocol !== requestUrl.protocol ||
      hostUrl.username !== "" ||
      hostUrl.password !== "" ||
      hostUrl.hostname === "" ||
      hostUrl.pathname !== "/" ||
      hostUrl.search !== "" ||
      hostUrl.hash !== ""
    ) {
      return null;
    }

    return hostUrl.origin;
  } catch {
    return null;
  }
}
