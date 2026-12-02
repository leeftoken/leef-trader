import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./token-risk.js";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

let ip = 10;
const call = (tokens: unknown) =>
  POST(
    new Request("https://leef-trader.vercel.app/api/token-risk", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `203.0.113.${ip++}` },
      body: JSON.stringify({ tokens }),
    }),
  );

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const scored = (copycat: number, scam: number) => ({
  model: "jev-latest",
  answers: {
    t0_copycat: { type: "noul", noul: copycat },
    t0_scam: { type: "noul", noul: scam },
  },
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllEnvs();
});

describe("POST /api/token-risk", () => {
  it("screens through the shared Jev gateway with no key and no model sent", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "");
    fetchMock.mockResolvedValue(reply(scored(0.9, 0.2)));
    const res = await call([{ symbol: "AAAA", contract: "gwytokena11" }]);
    expect(await res.json()).toEqual({
      available: true,
      results: { "AAAA@gwytokena11": { copycat: 0.9, scam: 0.2 } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://leef-trader-ai.leef-trader.workers.dev/api/judge");
    const sent = JSON.parse((init as RequestInit).body as string) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["questions", "state"]);
    expect(new Headers((init as RequestInit).headers).has("authorization")).toBe(false);
  });

  it("falls back to the legacy direct key only when the gateway fails", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "legacy-secret");
    fetchMock
      .mockResolvedValueOnce(reply({ error: { code: "X" } }, 502))
      .mockResolvedValueOnce(reply(scored(0.1, 0.8)));
    const res = await call([{ symbol: "BBBB", contract: "gwytokenb11" }]);
    expect(await res.json()).toMatchObject({ available: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe("https://api.typesafe.ai/v1/systemone");
  });

  it("is unavailable (fail-open for callers) when the gateway fails and there is no legacy key", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "");
    fetchMock.mockRejectedValue(new Error("network down"));
    const res = await call([{ symbol: "CCCC", contract: "gwytokenc11" }]);
    expect(await res.json()).toEqual({ available: false });
  });

  it("treats an answer payload that scores none of the tokens as unavailable, not safe", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "");
    fetchMock.mockResolvedValue(reply({ answers: { unrelated: { type: "noul", noul: 0.1 } } }));
    const res = await call([{ symbol: "DDDD", contract: "gwytokend11" }]);
    expect(await res.json()).toEqual({ available: false });
  });

  it("never calls upstream for known tokens or malformed requests", async () => {
    const known = await call([{ symbol: "LEEF", contract: "token.leef" }]);
    expect(known.status).toBe(200);
    const bad = await call([]);
    expect(bad.status).toBe(400);
  });
});
