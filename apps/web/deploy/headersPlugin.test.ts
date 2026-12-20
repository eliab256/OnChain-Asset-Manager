import { describe, expect, it } from "vitest";
import { netlifyHeaders, nginxHeaders } from "./headersPlugin";

const headers = { "Content-Security-Policy": "default-src 'self'", "X-Content-Type-Options": "nosniff" };

describe("host formats", () => {
  it("writes Netlify / Cloudflare _headers for every path", () => {
    expect(netlifyHeaders(headers)).toBe("/*\n  Content-Security-Policy: default-src 'self'\n  X-Content-Type-Options: nosniff\n");
  });

  it("writes nginx add_header lines with always, quoting the values", () => {
    const conf = nginxHeaders({ ...headers, "X-Test": 'a "b"' });
    expect(conf).toContain(`add_header Content-Security-Policy "default-src 'self'" always;`);
    expect(conf).toContain('add_header X-Test "a \\"b\\"" always;');
    expect(conf.startsWith("# Generated")).toBe(true);
  });
});
