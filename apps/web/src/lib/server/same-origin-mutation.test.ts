import { describe, expect, it } from "vitest";

import { isSameOriginMutationRequest } from "./same-origin-mutation.js";

describe("same-origin mutation guard", () => {
  it.each([
    "http://localhost:3000/api/projects/example/optimizer",
    "http://192.168.1.40:3000/api/projects/example/optimizer",
  ])("accepts a synthetic request from its URL origin when Host is absent: %s", (url) => {
    const request = new Request(url, {
      method: "PUT",
      headers: {
        origin: new URL(url).origin,
        "sec-fetch-site": "same-origin",
      },
    });

    expect(isSameOriginMutationRequest(request)).toBe(true);
  });

  it("uses the browser-supplied loopback Host when Next normalizes request.url", () => {
    const request = new Request(
      "http://localhost:39417/api/projects/example/optimizer",
      {
        method: "PUT",
        headers: {
          host: "127.0.0.1:39417",
          origin: "http://127.0.0.1:39417",
          "sec-fetch-site": "same-origin",
        },
      },
    );

    expect(isSameOriginMutationRequest(request)).toBe(true);
  });

  it("accepts matching LAN and localhost Host origins", () => {
    const lanRequest = new Request(
      "http://localhost:3000/api/projects/example/optimizer",
      {
        method: "PUT",
        headers: {
          host: "10.28.67.76:3000",
          origin: "http://10.28.67.76:3000",
          "sec-fetch-site": "same-origin",
        },
      },
    );
    const localhostRequest = new Request(
      "http://localhost:3000/api/projects/example/optimizer",
      {
        method: "PUT",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "sec-fetch-site": "same-origin",
        },
      },
    );

    expect(isSameOriginMutationRequest(lanRequest)).toBe(true);
    expect(isSameOriginMutationRequest(localhostRequest)).toBe(true);
  });

  it("rejects cross-origin, same-site, and metadata-free mutations", () => {
    const crossOrigin = new Request("http://localhost:3000/api/optimizer", {
      method: "PUT",
      headers: {
        origin: "http://attacker.localhost:3000",
        "sec-fetch-site": "cross-site",
      },
    });
    const sameSite = new Request("http://localhost:3000/api/optimizer", {
      method: "POST",
      headers: {
        origin: "http://other.localhost:3000",
        "sec-fetch-site": "same-site",
      },
    });
    const missingMetadata = new Request("http://localhost:3000/api/optimizer", {
      method: "POST",
    });

    expect(isSameOriginMutationRequest(crossOrigin)).toBe(false);
    expect(isSameOriginMutationRequest(sameSite)).toBe(false);
    expect(isSameOriginMutationRequest(missingMetadata)).toBe(false);
  });

  it("rejects a mismatched Origin even when Fetch Metadata says same-origin", () => {
    const request = new Request("http://localhost:39417/api/optimizer", {
      method: "PUT",
      headers: {
        host: "127.0.0.1:39417",
        origin: "http://attacker.example:39417",
        "sec-fetch-site": "same-origin",
      },
    });

    expect(isSameOriginMutationRequest(request)).toBe(false);
  });

  it("rejects cross-site metadata even when Origin matches Host", () => {
    const request = new Request("http://localhost:39417/api/optimizer", {
      method: "PUT",
      headers: {
        host: "127.0.0.1:39417",
        origin: "http://127.0.0.1:39417",
        "sec-fetch-site": "cross-site",
      },
    });

    expect(isSameOriginMutationRequest(request)).toBe(false);
  });

  it("rejects opaque null origins", () => {
    const request = new Request("http://localhost:39417/api/optimizer", {
      method: "PUT",
      headers: {
        host: "127.0.0.1:39417",
        origin: "null",
        "sec-fetch-site": "same-origin",
      },
    });

    expect(isSameOriginMutationRequest(request)).toBe(false);
  });

  it("rejects malformed Host authorities", () => {
    const request = new Request("http://localhost:39417/api/optimizer", {
      method: "PUT",
      headers: {
        host: "127.0.0.1:39417/optimizer",
        origin: "http://127.0.0.1:39417",
        "sec-fetch-site": "same-origin",
      },
    });

    expect(isSameOriginMutationRequest(request)).toBe(false);
  });

  it("does not trust forwarded host headers when checking the request origin", () => {
    const request = new Request("http://localhost:39417/api/optimizer", {
      method: "PUT",
      headers: {
        host: "127.0.0.1:39417",
        origin: "http://attacker.example:39417",
        "sec-fetch-site": "same-origin",
        "x-forwarded-host": "attacker.example:39417",
        "x-forwarded-proto": "http",
      },
    });

    expect(isSameOriginMutationRequest(request)).toBe(false);
  });
});
