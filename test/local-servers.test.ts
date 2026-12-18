import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { checkBackend } from "../src/availability.ts";
import { isLocalBackend, LocalServers } from "../src/local-servers.ts";
import { makeBackend } from "./helpers.ts";

const servers: http.Server[] = [];

async function serve(handler: http.RequestListener, port = 0): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function closeAll(): Promise<void> {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

afterEach(closeAll);

const at = (baseUrl: string) => makeBackend({ id: "local", adapter: "openai", baseUrl });
const refused = (async () => {
  throw new TypeError("fetch failed");
}) as typeof fetch;

test("only an openai backend on a loopback address is local", () => {
  for (const url of [
    "http://localhost:11434/v1",
    "http://LOCALHOST:1234/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.8.9.1/v1",
    "http://[::1]:11434/v1",
  ]) {
    assert.equal(isLocalBackend(at(url)), true, url);
  }
  for (const url of [
    "https://api.deepseek.com",
    "http://localhost.example.com/v1",
    "http://127.0.0.1.example.com/v1",
    "http://localhost@example.com/v1",
    "http://192.168.1.20:11434/v1",
    "http://0.0.0.0:11434/v1",
    "not a url",
  ]) {
    assert.equal(isLocalBackend(at(url)), false, url);
  }
  const gemini = makeBackend({ id: "g", adapter: "gemini", baseUrl: "http://localhost:1/v1" });
  assert.equal(isLocalBackend(gemini), false);
  assert.equal(isLocalBackend(makeBackend({ id: "o", adapter: "openai" })), false);
});

test("a local backend is available once its server answers, whatever the status", async () => {
  const paths: string[] = [];
  const port = await serve((req, res) => {
    paths.push(String(req.url));
    res.writeHead(401).end();
  });
  const backend = at(`http://127.0.0.1:${port}/v1`);
  const local = new LocalServers();
  const check = () => checkBackend(backend, {}, () => true, local.reason);
  assert.equal(check().available, false, "not before it was asked");
  await local.refresh([backend]);
  assert.deepEqual(check(), { available: true });
  assert.deepEqual(paths, ["/v1/models"]);
});

test("a server that isn't running is named with its port", async () => {
  const local = new LocalServers({ fetch: refused });
  const reason = async (url: string) => {
    await local.refresh([at(url)]);
    return checkBackend(at(url), {}, () => true, local.reason);
  };
  assert.deepEqual(await reason("http://localhost:11434/v1"), {
    available: false,
    reason: "Ollama isn't running on port 11434",
  });
  assert.equal(
    (await reason("http://127.0.0.1:1234/v1")).reason,
    "LM Studio isn't running on port 1234",
  );
  assert.equal(
    (await reason("http://localhost:8080/v1")).reason,
    "No local server is running on port 8080",
  );
  assert.equal(
    (await reason("http://localhost/v1")).reason,
    "No local server is running on port 80",
  );
});

test("a server that takes the connection but never answers is unavailable, with that reason", async () => {
  const port = await serve(() => {});
  const backend = at(`http://127.0.0.1:${port}/v1`);
  const local = new LocalServers({ timeoutMs: 50 });
  await local.refresh([backend]);
  assert.equal(local.reason(backend), `The local server on port ${port} isn't answering`);
});

test("an answer is reused for a while, then a stopped or started server is noticed", async () => {
  let now = 0;
  let up = false;
  let asked = 0;
  const local = new LocalServers({
    ttlMs: 1000,
    now: () => now,
    fetch: (async () => {
      asked += 1;
      if (!up) throw new TypeError("fetch failed");
      return new Response("{}");
    }) as typeof fetch,
  });
  const backend = at("http://localhost:11434/v1");
  // Two backends on one server ask it once, also when they ask at the same time.
  await Promise.all([local.refresh([backend, { ...backend, id: "b" }]), local.refresh([backend])]);
  assert.equal(asked, 1);
  up = true;
  await local.refresh([backend]);
  assert.match(local.reason(backend) ?? "", /isn't running/);
  now = 1000;
  await local.refresh([backend]);
  assert.equal(local.reason(backend), null);
  up = false;
  await local.refresh([backend], true);
  assert.match(local.reason(backend) ?? "", /isn't running/, "force asks again at once");
  assert.equal(asked, 3);
});

test("a remote host is never asked and never held back", async () => {
  const local = new LocalServers({
    fetch: (async () => assert.fail("asked a remote host")) as typeof fetch,
  });
  const backend = at("https://api.example.test/v1");
  await local.refresh([backend]);
  assert.equal(local.reason(backend), null);
});

test("a missing key or model is reported ahead of the server", () => {
  const local = new LocalServers({ fetch: refused });
  const backend = { ...at("http://localhost:1234/v1"), requiresEnv: ["LM_KEY"] };
  assert.equal(checkBackend(backend, {}, () => true, local.reason).reason, "Set LM_KEY");
  assert.equal(
    checkBackend({ ...backend, model: "" }, { LM_KEY: "k" }, () => true, local.reason).reason,
    "No model configured",
  );
});
